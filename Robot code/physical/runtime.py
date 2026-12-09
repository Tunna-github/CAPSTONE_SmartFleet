"""Opt-in JetRacer mission runtime. No roslaunch, installs or notebook mutation."""
import datetime
import json
import math
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
import uuid
from auto_heading import HEADING_HOLD, TASK_HEADING_AGE
from odometry_tracking import OdometryTracking
from localization import Localizer
from mission import MissionAgent
from protocol import utc, validate_map, validate_profile
from line_vision import MOVING_MARKER_AGE, STILL_MARKER_AGE, MarkerLineVision, is_line_demo


class NativeIO:
    def __init__(self, profile, directory):
        import raw_camera
        self.p,self.folder,self.camera=profile,directory,raw_camera
        self.line_demo=is_line_demo(profile)
        self.latest={}
        self.vision_t=-1e9
        self.alive=False
        self.proc=self.bridge=self.reader=None
        self.desired=(0,0,-1e9)
        self.distance=0
        self.last_odom=None
        self.battery={}
        self.fault=None
        self.preview_jpeg=b''
        self.marker_map = (None, frozenset())
        self.scan_urgent = False
        self.waiting_for_task = False
        self.diagnostics = None
        self.marker_diagnostics = ({}, {})
        self.unread_checkpoint = None
        self.heading_token = self.heading_result = None
        self.heading_motion_at = -1e9

    def start(self, observe_only=False):
        self.camera.load_cv()
        self.localizer=(MarkerLineVision(self.p,self.camera.cv2,self.camera.np) if self.line_demo
                        else Localizer(self.p,self.camera.cv2,self.camera.np))
        if self.line_demo:
            from vision_recorder import VisionRecorder
            self.camera.cv2.setNumThreads(1)
            self.diagnostics = VisionRecorder(self.folder, self.camera.cv2,
                                              self.p.get('visionRecorder', {}))
        self.bridge=self.camera.NotebookBridge(self.folder)
        self.bridge.start()
        self.reader=self.camera.RawReader(str(self.bridge.path),max_age=.5)
        env=os.environ.copy()
        for key in ('PYTHONPATH','PYTHONHOME','PYTHONSTARTUP'):
            env.pop(key,None)
        env['SMARTFLEET_SCAN_YAW_RAD']=str(self.p['scanMountYawRad'])
        env['SMARTFLEET_MOTION_LIMIT_S']='50' if self.line_demo else '20'
        env['SMARTFLEET_REQUIRE_LIDAR']='false' if self.line_demo and self.p.get('supervisedNoLidar') else 'true'
        self.log=(self.folder/'ros-io.log').open('wb')
        shell='source /opt/ros/melodic/setup.bash && source "$HOME/catkin_ws/devel/setup.bash" && exec python2 -u "$@"'
        command=['bash','-c',shell,'smartfleet-physical',str(Path(__file__).with_name('ros_io_bridge.py'))]
        if observe_only:
            command.append('--observe-only')
        self.proc=subprocess.Popen(command,
            env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=self.log,start_new_session=True)
        self.alive=True
        self.workers=[]
        for fn in (self.read_loop,self.camera_loop,self.command_loop,self.battery_loop):
            t=threading.Thread(target=fn)
            t.daemon=True
            t.start()
            self.workers.append(t)
        # ROS/tf imports exceed four seconds on the real Jetson. Keep motion
        # disarmed while waiting; this deadline does not relax the drive watchdog.
        deadline=time.monotonic()+20
        while time.monotonic()<deadline and not self.latest and not self.fault and self.proc.poll() is None:
            time.sleep(.02)
        if self.fault or not self.latest or self.proc.poll() is not None:
            detail=(self.folder/'ros-io.log').read_text(errors='replace').strip()[-2000:]
            message=self.fault or 'ROS IO startup timed out after 20 seconds (exit={})'.format(self.proc.poll())
            raise RuntimeError(message+('\nROS IO log:\n'+detail if detail else ''))

    def drive(self,v,steer):
        self.desired=(v,steer,time.monotonic())

    def command_loop(self):
        try:
            while self.alive:
                v,s,t=self.desired
                if time.monotonic()-t>.25:
                    if v:
                        self.fault='Mission control loop stalled; manual recovery required'
                    v=s=0
                if self.fault:
                    v=s=0
                self.proc.stdin.write((json.dumps(dict(v=v,steer=s,armed=bool(v)))+'\n').encode())
                self.proc.stdin.flush()
                time.sleep(.05)
        except Exception as ex:
            self.fault='ROS control link failed: '+str(ex)

    def read_loop(self):
        try:
            for line in iter(self.proc.stdout.readline,b''):
                try:
                    record=json.loads(line.decode())
                    if 't' not in record:
                        continue
                    self.latest=record
                    if self.heading_token is not None and not self.stationary(record.get('data', {})):
                        self.heading_motion_at = time.monotonic()
                    o=record.get('data',{}).get('odom')
                    if o and self.last_odom and o['stamp']!=self.last_odom['stamp']:
                        delta=math.hypot(o['x']-self.last_odom['x'],o['y']-self.last_odom['y'])
                        if delta>.12 and not self.line_demo:
                            self.fault='Encoder odometry discontinuity'
                        else:
                            self.distance+=delta
                    if o:
                        self.last_odom=o
                    if record.get('reason') in ('CONTINUOUS_MOTION_LIMIT','CONTROL_HEARTBEAT_TIMEOUT') and self.desired[0]:
                        self.fault='ROS watchdog stopped the mission: '+record['reason']
                except ValueError:
                    continue
        finally:
            if self.alive:
                self.fault='ROS IO process disconnected'

    def camera_loop(self):
        if self.line_demo:
            self.line_camera_loop()
            return
        detector = self.camera.Detector(tuned=True)
        preview_at = 0
        try:
            with (self.folder/'aruco.jsonl').open('a', buffering=1) as log:
                while self.alive:
                    self.bridge.check()
                    frame = self.reader.latest()
                    data = self.latest.get('data', {})
                    if frame is None or 'imu' not in data or 'odom' not in data:
                        time.sleep(.01)
                        continue
                    begin = time.monotonic()
                    gray = frame['gray']
                    corners, raw_ids, _ = detector.run(gray)
                    ids = [] if raw_ids is None else raw_ids.flatten().tolist()
                    self.localizer.vision(corners, ids, gray.shape[1], gray.shape[0], data, begin)
                    self.vision_t = time.monotonic()
                    if begin - preview_at > .2:
                        cv, np = self.camera.cv2, self.camera.np
                        preview = cv.cvtColor(gray, cv.COLOR_GRAY2BGR)
                        if ids:
                            cv.aruco.drawDetectedMarkers(preview, corners, np.asarray(ids, dtype=np.int32).reshape(-1, 1))
                        okay, jpeg = cv.imencode('.jpg', preview, [cv.IMWRITE_JPEG_QUALITY, 75])
                        if okay:
                            self.preview_jpeg = jpeg.tobytes()
                        preview_at = begin
                    log.write(json.dumps(dict(t=begin, seq=frame['seq'], ids=ids,
                              corners=[c.reshape(4, 2).tolist() for c in corners],
                              headerAgeMs=frame['header_age_ms'], markers=self.localizer.markers))+'\n')
                    time.sleep(max(0, .05-(time.monotonic()-begin)))
        except Exception as exc:
            self.fault = 'Camera/localization failed: ' + str(exc)

    @staticmethod
    def stationary(data):
        return abs(data.get('odom', {}).get('v', 999)) < .015 and abs(data.get('imu', {}).get('wz', 999)) < .08

    def line_camera_loop(self):
        from robust_marker import LatestMarkerWorker
        worker = None
        diagnostics_at = 0
        last_key = None
        last_capture = 0
        marker_info = {}
        last_read = {}
        last_preview_scan = None
        preview_lines = {}
        try:
            worker = LatestMarkerWorker(self.camera.Detector(tuned=True), self.camera.Detector(),
                                        record_scans=self.diagnostics.enabled)
            while self.alive:
                self.bridge.check()
                frame = self.reader.latest()
                begin = time.monotonic()
                record = self.latest
                data = record.get('data', {})
                ages = record.get('ages', {})
                stationary = (0 <= begin-record.get('t', -1e9) < .3 and
                              all(0 <= ages.get(key, 999) < .5 for key in ('odom', 'imu')) and self.stationary(data))
                context = (self.marker_map, stationary)
                decoded = worker.poll()
                marker_age = STILL_MARKER_AGE if stationary else MOVING_MARKER_AGE
                if decoded and decoded['context'] == context and 0 <= begin-decoded['stamp'] < marker_age:
                    stamp = decoded['stamp']
                    if decoded['conflict']:
                        self.localizer.clear_markers()
                    nearby = decoded['observations']
                    self.localizer.update_markers([p for _, p in nearby], [i for i, _ in nearby], stamp, context)
                    marker_info = {k: decoded[k] for k in ('stamp', 'seq', 'ids', 'method', 'ms', 'conflict',
                                                           'unreadCheckpoint')}
                    self.unread_checkpoint = (stamp, context) if decoded['unreadCheckpoint'] else None
                    marker_info['closeIds'] = [i for i, _ in nearby]
                    token = decoded.get('headingToken')
                    if token is not None and token == (self.heading_token, self.heading_motion_at):
                        self.heading_result = (token, decoded['seq'][0], context, decoded['heading'],
                                               decoded['headingDiagnostics'])
                        marker_info['heading'] = decoded['heading']
                        marker_info['headingDiagnostics'] = decoded['headingDiagnostics']
                        marker_info['headingProcessingMs'] = decoded.get('headingProcessingMs')
                    if marker_info['ids'] and not marker_info['conflict']:
                        last_read = marker_info
                    self.marker_diagnostics = (marker_info, last_read)
                    decoded['line'] = preview_lines.get(decoded['seq'])
                    last_preview_scan = decoded if decoded['ids'] and not decoded['conflict'] else None
                if frame is None or frame['key'] == last_key:
                    time.sleep(.008)
                    continue
                if last_key is not None and last_key[0] != frame['key'][0]:
                    last_capture = 0
                    self.localizer.clear_markers()
                    self.unread_checkpoint = None
                    preview_lines.clear()
                    marker_info, last_read = {}, {}
                    last_preview_scan = None
                    self.marker_diagnostics = (marker_info, last_read)
                last_key = frame['key']
                source_capture = frame['captured']
                if source_capture > 0:
                    if source_capture <= last_capture:
                        continue
                    last_capture = source_capture
                gray = frame['gray']
                age = max(0, frame['bridge_age_ms'], frame['header_age_ms'] or 0)/1000
                stamp = begin-age
                if age >= MOVING_MARKER_AGE:
                    continue
                if context[0][1]:
                    token = self.heading_token
                    motion_at = self.heading_motion_at
                    heading_token = ((token, motion_at) if token is not None and stationary and source_capture > 0
                                     and stamp > max(token, motion_at) else None)
                    worker.submit(gray, stamp, frame['key'], context, self.scan_urgent, heading_token=heading_token)
                self.localizer.update_line(gray, (), stamp)
                finish = time.monotonic()
                self.vision_t = stamp
                if self.diagnostics.preview_enabled:
                    preview_lines[frame['key']] = self.localizer.line
                    if len(preview_lines)>8:
                        del preview_lines[next(iter(preview_lines))]
                if finish >= diagnostics_at:
                    diagnostics_at = finish+.5
                    annotated = None
                    if (last_preview_scan and last_preview_scan['context'] == context and
                            0 <= finish-last_preview_scan['stamp'] < marker_age):
                        annotated = last_preview_scan
                    self.diagnostics.submit_frame(gray, dict(
                        seq=frame['seq'], capturedAt=stamp, cameraAgeMs=age*1000, line=self.localizer.line,
                        lineMs=(finish-begin)*1000, marker=marker_info, markerScans=worker.drain_scan_log(),
                        odom=data.get('odom'), imu=data.get('imu'), lidar=data.get('lidar')),
                        annotated=annotated)
                # Keep the normal 20 Hz budget once a mission can move.
                interval = .10 if self.waiting_for_task else .05
                time.sleep(max(0, interval-(time.monotonic()-begin)))
        except Exception as exc:
            self.fault = 'Camera/localization failed: ' + str(exc)
        finally:
            if worker is not None:
                worker.close()

    def battery_loop(self):
        try:
            from jetcard.ina219 import INA219
            ina=INA219(addr=self.p['battery']['address'])
            full,empty=self.p['battery']['fullVoltage'],self.p['battery']['emptyVoltage']
            while self.alive:
                bus=float(ina.getBusVoltage_V())
                voltage=bus+float(ina.getShuntVoltage_mV())/1000
                if not math.isfinite(voltage) or not 0<voltage<30:
                    raise ValueError('Invalid battery voltage')
                self.battery=dict(t=time.monotonic(),batteryVoltage=voltage,
                    batteryPercent=max(0,min(100,100*(bus-empty)/(full-empty))))
                time.sleep(1)
        except Exception as ex:
            self.battery={}
            self.fault='Battery sensor failed: '+str(ex)

    def sample(self):
        now=time.monotonic()
        record=self.latest
        data=record.get('data',{})
        pose=self.localizer.pose(data,now) if not self.line_demo and 'odom' in data and 'imu' in data else None
        required=('odom','imu','camera') if self.line_demo and self.p.get('supervisedNoLidar') else ('odom','imu','camera','lidar')
        fresh=(now-record.get('t',-1e9)<.3 and all(0<=record.get('ages',{}).get(k,999)<.5 for k in required))
        battery=self.battery if now-self.battery.get('t',-1e9)<3 else {}
        result=dict(t=now,healthy=bool(fresh and not self.fault and now-self.vision_t<.4),poseValid=bool(pose),
            stationary=self.stationary(data),
            markers=dict(self.localizer.markers),lidar=data.get('lidar',{'status':'NO_SCAN_DATA','distanceCm':None}),
            encoderDistanceM=self.distance,linearVelocity=data.get('odom',{}).get('v'),
            angularVelocity=data.get('imu',{}).get('wz'))
        result.update({k:v for k,v in battery.items() if k!='t'})
        if self.line_demo:
            context = (self.marker_map, result['stationary'])
            if self.localizer.marker_context != context:
                result['markers'] = {}
            else:
                marker_age = STILL_MARKER_AGE if result['stationary'] else MOVING_MARKER_AGE
                result['markers'] = {i: m for i, m in result['markers'].items() if 0 <= now-m['t'] < marker_age}
            latest_marker, _ = self.marker_diagnostics
            unread = self.unread_checkpoint
            result['unreadCheckpoint'] = bool(unread and unread[1] == context and
                                               0 <= now-unread[0] < MOVING_MARKER_AGE)
            result['markerConflict'] = bool(latest_marker.get('conflict') and
                                            0 <= now-latest_marker['stamp'] < .30)
            heading = self.heading_result
            if heading and self.heading_token is not None:
                obs, diagnostic = heading[3:]
                diagnostic = dict(diagnostic or {})
                result['headingDiagnostics'] = diagnostic
                if not result['healthy'] or not result['stationary'] or result['markerConflict']:
                    diagnostic['reason'] = ('motion' if not result['stationary'] else
                                            'marker_conflict' if result['markerConflict'] else 'sensors_or_camera_stale')
                elif heading[1] != self.reader.inode:
                    diagnostic['reason'] = 'camera_restarted'
                elif heading[:3] != ((self.heading_token, self.heading_motion_at), self.reader.inode, context):
                    diagnostic['reason'] = 'context_changed'
                elif obs:
                    age = now-obs['t']
                    native_age = now-obs['nativeAt'] if obs['nativeAt'] is not None else None
                    diagnostic['ageMs'] = round(age*1000, 1)
                    diagnostic['nativeAgeMs'] = round(native_age*1000, 1) if native_age is not None else None
                    if any(i != obs['id'] for i in result['markers']):
                        diagnostic['reason'] = 'checkpoint_changed'
                    elif not 0 <= age < HEADING_HOLD:
                        diagnostic['reason'] = 'evidence_expired'
                    elif obs['confirmed'] and (native_age is None or native_age >= HEADING_HOLD):
                        diagnostic['reason'] = 'native_anchor_expired'
                    else:
                        display = dict(obs, epoch=(heading[:2], obs['generation']))
                        result['autoHeadingDisplay'] = display
                        if age < TASK_HEADING_AGE and obs['confirmed']:
                            result['autoHeading'] = display
            result.update(line=dict(self.localizer.line),localMotion={k:data.get('odom',{}).get(k) for k in ('x','y','yaw')})
            if any(result['localMotion'][k] is None for k in ('x','y','yaw')):result['localMotion']=None
        if pose:
            result.update(pose)
        return result

    def close(self):
        self.drive(0,0)
        self.alive=False
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.stdin.write(b'{"armed":false,"v":0,"steer":0}\n')
                self.proc.stdin.flush()
                self.proc.stdin.close()
                self.proc.wait(timeout=3)
            except Exception:
                self.proc.terminate()
        for t in getattr(self,'workers',[]):
            t.join(timeout=2)
        if self.diagnostics is not None:
            self.diagnostics.close()
        if self.bridge:
            self.bridge.close()
        if self.reader:
            self.reader.close()
        if hasattr(self,'log'):
            self.log.close()


class PhysicalRuntime:
    def __init__(self,profile_path):
        self.p=json.loads(Path(profile_path).read_text())
        validate_profile(self.p)  # Before importing hardware packages or creating publishers.
        if (self.p.get('scanMountYawRad') is None or (not is_line_demo(self.p) and not self.p['battery'].get('validated')) or
            not 0<self.p['battery'].get('emptyVoltage',0)<self.p['battery'].get('fullVoltage',0)<30):
            raise ValueError('LiDAR mounting and battery scale must be verified')
        folder=Path.home()/'.smartfleet'/'physical'/self.p['robotCode']
        self.folder=folder/('run-'+datetime.datetime.now().strftime('%Y%m%d-%H%M%S')+'-'+uuid.uuid4().hex[:6])
        self.folder.mkdir(parents=True)
        self.io=NativeIO(self.p,self.folder)
        self.messages=queue.Queue(maxsize=256)
        self.direction_requests=queue.Queue(maxsize=1)
        self.direction_confirmation=''
        self.running=False
        self.clock_anchor=None
        self.map_request=None
        self.run_id=str(uuid.uuid4())
        self.sequence=0
        self.agent=MissionAgent(self.p,self.publish,self.io.drive,folder/'mission-hold.json',server_now=self.server_now)
        tracking = OdometryTracking(self.p)
        self.odometry_tracking = tracking if self.agent.line_demo and tracking.enabled else None

    def server_now(self):
        if not self.clock_anchor:
            raise ValueError('Backend clock reference unavailable')
        return self.clock_anchor[0]+time.monotonic()-self.clock_anchor[1]

    def publish(self,topic,data):
        self.client.publish(topic,json.dumps(data,allow_nan=False),qos=1,retain=False)

    def start(self):
        import paho.mqtt.client as mqtt
        # Explicit identity must match the Admin registry, and differ from all Webots identities.
        self.client=mqtt.Client(client_id=self.p['mqttClientId'],clean_session=True)
        self.client.reconnect_delay_set(1,5)
        def connected(cli,userdata,flags,rc,*_):
            try:self.messages.put_nowait(('connect',dict(rc=int(getattr(rc,'value',rc)))))
            except queue.Full:
                self.io.fault='MQTT queue overflow'
                return
            for name in ('command','status-ack','qr-progress-ack','nav-control','navigation-ack','localization-map'):
                cli.subscribe(self.agent.topic(name),qos=1)
        def disconnected(*_):
            self.io.drive(0,0)
            self.agent.connected=False
            try:self.messages.put_nowait(('disconnect',{}))
            except queue.Full:self.io.fault='MQTT queue overflow'
        def message(cli,userdata,msg):
            if msg.retain or len(msg.payload)>65536:
                return
            try:
                data=json.loads(msg.payload.decode())
                if not isinstance(data,dict):return
                suffix=msg.topic.rsplit('/',1)[-1]
                if (suffix=='command' and data.get('command')!='EXECUTE_TASK' and self.agent.route and
                    all(data.get(k)==self.agent.route[k] for k in ('taskId','assignmentId','missionId')) and
                    data.get('commandId') not in self.agent.commands):
                    self.io.drive(0,0)
                self.messages.put_nowait((suffix,data))
            except (ValueError,queue.Full):
                self.io.fault='Invalid MQTT message or event queue overflow'
        self.client.on_connect=connected
        self.client.on_disconnect=disconnected
        self.client.on_message=message
        try:self.io.start()
        except Exception:
            self.io.close()
            raise
        self.client.connect_async(self.p['brokerHost'],self.p['brokerPort'],keepalive=15)
        self.client.loop_start()
        self.running=True
        self.thread=threading.Thread(target=self.loop)
        self.thread.daemon=True
        self.thread.start()
        print('Physical agent running:',self.p['robotCode'],'| journal:',self.agent.path,'| state:',self.agent.state)
        return self

    def request_map(self):
        event=str(uuid.uuid4())
        recovery=self.agent.journal_identity()
        self.map_request=(event,time.monotonic(),recovery)
        self.publish(self.agent.topic('qr-progress'),dict(event='LOCALIZATION_CONFIG',eventId=event,recovery=recovery))

    def direction_origin(self):
        agent = self.agent
        if self.running and agent.can_confirm_direction():
            return agent.current, agent.map['mapRevision']
        return None

    def request_direction_confirmation(self, checkpoint, next_checkpoint):
        origin = self.direction_origin()
        if origin is None or origin[0] != checkpoint:
            self.direction_confirmation = 'Direction unchanged. Current checkpoint is not confirmed.'
            return
        try:
            self.direction_requests.put_nowait((checkpoint, next_checkpoint, origin[1]))
        except queue.Full:
            return

    def process_direction_confirmation(self):
        try:
            checkpoint, next_checkpoint, revision = self.direction_requests.get_nowait()
        except queue.Empty:
            return
        if self.direction_origin() != (checkpoint, revision):
            self.direction_confirmation = 'Direction unchanged. Checkpoint is no longer confirmed.'
            return
        try:
            direction = self.agent.confirm_direction(checkpoint, next_checkpoint)
            self.direction_confirmation = 'QR{} → QR{} ({}) confirmed. Wait for Backend READY before assigning.'.format(
                checkpoint, next_checkpoint, direction)
        except ValueError as exc:
            self.direction_confirmation = str(exc)

    def receive(self,suffix,data):
        a=self.agent
        if suffix=='connect':
            a.connected=data['rc']==0
            if a.heading_mode != 'OFF':
                self.io.heading_token = None
                if a.heading_mode == 'ACTIVE':
                    a.clear_heading_ready()
                    if a.state == 'IDLE':
                        a.map = None
                        self.clock_anchor = None
                        if a.connected:
                            self.publish(a.topic('qr-progress'), dict(event='LOCALIZATION_LOST', eventId=str(uuid.uuid4())))
            a.ready=False
            if a.route:
                a.fail('MQTT reconnect/restart during mission; physical recovery required')
            if a.connected:self.request_map()
        elif suffix=='disconnect':
            if a.heading_mode != 'OFF':
                self.io.heading_token = None
                if a.heading_mode == 'ACTIVE':
                    a.clear_heading_ready()
            a.ready=False
            self.map_request=None
            if a.route:a.fail('MQTT disconnected; retain mission/load/traffic locks')
        elif suffix=='localization-map':
            if not a.connected or not self.map_request or data.get('eventId')!=self.map_request[0]:return
            elapsed=time.monotonic()-self.map_request[1]
            if not 0<=elapsed<5:return
            if is_line_demo(self.p) and data.get('lineDemoAllowed') is not True:
                raise ValueError('Enable this PHYSICAL robot in backend PhysicalRobots:LineDemoRobotCodes; stop/return-to-charge mode must be disabled for this demo')
            validate_map(self.p,data['map'])
            recovery=self.map_request[2]
            if recovery is not None and data.get('recoveredJournal')==recovery and not self.io.fault:
                if a.release_journal(recovery):
                    # Only a fresh map handshake can establish the clock for READY and motion.
                    a.map=None
                    self.clock_anchor=None
                    print('[RECOVERED] Archived mission journal for task',recovery['taskId'])
            if elapsed>1:return
            if a.route and data['map']['mapRevision']!=a.route['mapRevision']:
                a.fail('Map revision changed during physical mission')
                return
            # Conservative clock bound; never modify Jetson system time.
            self.clock_anchor=(utc(data['serverTimeUtc'])+elapsed,time.monotonic())
            if a.heading_mode != 'OFF' and (not a.map or a.map['mapRevision'] != data['map']['mapRevision']):
                self.io.heading_token = None
                if a.heading_mode == 'ACTIVE':
                    a.clear_heading_ready(announce=True)
            a.map=data['map']
            if a.line_demo:
                self.io.marker_map = (a.map['mapRevision'], frozenset(
                    marker['arucoId'] for marker in a.map['markers'] if 0 <= marker['arucoId'] < 50))
            self.map_request=None
        elif suffix=='nav-control':
            # Navigation traffic may arrive before LOCALIZATION_CONFIG.
            # No directive can be timed safely until the backend clock is known.
            if self.clock_anchor is None:
                self.io.drive(0,0)
                return
            a.nav(data)
        elif suffix=='command':
            if a.heading_mode == 'ACTIVE' and data.get('command') == 'EXECUTE_TASK' and a.state == 'IDLE':
                a.sample = self.io.sample()
            try:a.on_command(data)
            except ValueError as exc:
                self.io.drive(0,0)
                if data.get('command')=='EXECUTE_TASK' and all(type(data.get(k)) is int for k in ('taskId','assignmentId','missionId')):
                    self.publish(a.topic('status'),dict(event='MISSION_FAILED',eventId=str(uuid.uuid4()),
                        taskId=data['taskId'],assignmentId=data['assignmentId'],missionId=data['missionId'],reason='Physical route rejected: '+str(exc)))
                print('[REJECTED]',str(exc))
            if a.heading_mode != 'OFF' and a.state != 'IDLE':
                self.io.heading_token = None
        else:
            if a.heading_mode == 'ACTIVE' and suffix == 'qr-progress-ack' and a.state == 'IDLE':
                a.sample = self.io.sample()
            a.ack(suffix,data)

    def loop(self):
        telemetry_at=pose_at=map_at=0
        last_heading_status = last_heading_reason = None
        log=(self.folder/'events.jsonl').open('a',buffering=1)
        try:
            while self.running:
                for _ in range(64):
                    try:suffix,data=self.messages.get_nowait()
                    except queue.Empty:break
                    log.write(json.dumps(dict(t=time.monotonic(),topic=suffix,data=data))+'\n')
                    self.receive(suffix,data)
                sample=self.io.sample()
                if self.agent.ready and not is_line_demo(self.p) and (not sample.get('healthy') or not sample.get('poseValid')):
                    self.agent.ready=False
                    if self.agent.pending and self.agent.pending['kind']=='READY':self.agent.pending=None
                    if self.agent.connected:
                        self.publish(self.agent.topic('qr-progress'),dict(event='LOCALIZATION_LOST',eventId=str(uuid.uuid4())))
                if self.io.fault and self.agent.route and self.agent.state!='FAILED':self.agent.fail(self.io.fault)
                self.agent.tick(sample)
                tracker = self.odometry_tracking
                if tracker is not None:
                    record = self.io.latest
                    odom_fresh = (0 <= time.monotonic()-record.get('t', -1e9) < .3
                                  and 0 <= record.get('ages', {}).get('odom', 999) < .35)
                    try:
                        tracker.observe(self.agent, record.get('data', {}).get('odom') if odom_fresh else None)
                    except Exception as exc:
                        self.odometry_tracking = tracker = None
                        log.write(json.dumps(dict(t=sample['t'], topic='odometry-tracking', error=type(exc).__name__))+'\n')
                if self.agent.heading_mode != 'OFF':
                    info = sample.get('headingDiagnostics', {'reason': 'waiting_for_heading_context'})
                    display = sample.get('autoHeadingDisplay', {})
                    status = (bool(sample.get('autoHeading')), display.get('direction') if display.get('confirmed') else None)
                    if status != last_heading_status or (info.get('reason') in
                            ('marker_conflict', 'checkpoint_changed', 'direction_changed', 'heading_error',
                             'context_changed', 'camera_restarted', 'sensors_or_camera_stale', 'motion')
                            and info.get('reason') != last_heading_reason):
                        log.write(json.dumps(dict(t=sample['t'], topic='auto-heading', data=dict(
                            info, eligible=status[0], displayed=status[1])))+'\n')
                    last_heading_status, last_heading_reason = status, info.get('reason')
                if self.agent.heading_mode != 'OFF':
                    if (self.agent.state == 'IDLE' and self.agent.connected and self.agent.map
                            and self.agent.sensor_safe(False) and sample['stationary']):
                        if self.io.heading_token is None:
                            self.io.heading_token = time.monotonic()
                    else:
                        self.io.heading_token = None
                if getattr(self.io, 'diagnostics', None) is not None:
                    agent = self.agent
                    desired = self.io.desired
                    self.io.waiting_for_task = agent.state in ('IDLE', 'VERIFY')
                    self.io.scan_urgent = agent.state in ('IDLE', 'VERIFY', 'MOVING')
                    reason = agent.error or self.io.fault or ('Confirming checkpoint' if
                        agent.checkpoint_scan and agent.state == 'MOVING' else None)
                    if not reason and not desired[0]:
                        reason = ('No fresh line' if agent.state == 'MOVING' and
                            (not sample['line'].get('visible') or sample['t']-sample['line'].get('t', -1e9) >= .30) else
                            agent.communication_warning or self.io.latest.get('reason') or agent.state)
                    self.io.diagnostics.submit_state(dict(t=sample['t'], mission=agent.route.get('missionId')
                        if agent.route else None, state=agent.state, checkpoint=agent.current,
                        mqtt=agent.connected, speedCommand=desired[0], steeringCommand=desired[1],
                        speedMeasured=sample.get('linearVelocity'), batteryPercent=sample.get('batteryPercent'),
                        reason=reason))
                self.process_direction_confirmation()
                now=time.monotonic()
                if self.agent.connected and now>=map_at:
                    self.request_map()
                    map_at=now+5
                if self.agent.connected and now>=telemetry_at:
                    telemetry={k:sample[k] for k in ('batteryPercent','batteryVoltage','linearVelocity','angularVelocity','encoderDistanceM') if sample.get(k) is not None}
                    if sample.get('poseValid'):
                        telemetry.update(positionX=sample['x'],positionY=sample['y'],heading=sample['headingDeg'])
                    if tracker is not None and self.clock_anchor:
                        captured = datetime.datetime.utcfromtimestamp(self.server_now()).isoformat()+'Z'
                        telemetry['odometryTracking'] = tracker.packet(self.agent.session, captured)
                    self.publish(self.agent.topic('telemetry'),telemetry)
                    self.publish(self.agent.topic('lidar'),sample['lidar'] if sample['healthy'] else dict(status='NO_SCAN_DATA',distanceCm=None))
                    telemetry_at=now+1
                if self.agent.connected and self.agent.map and self.clock_anchor and sample.get('poseValid') and now>=pose_at:
                    scale=self.p['metersPerGridCell']
                    self.sequence+=1
                    self.publish(self.agent.topic('pose'),dict(robotCode=self.p['robotCode'],runId=self.run_id,sequence=self.sequence,
                        mapRevision=self.agent.map['mapRevision'],source='ARUCO_IMU_ODOMETRY',frame='GRID_COL_ROW',
                        x=-sample['y']/scale,y=-sample['x']/scale,yaw=sample['headingDeg'],
                        capturedAtUtc=datetime.datetime.utcfromtimestamp(self.server_now()).isoformat()+'Z'))
                    pose_at=now+.2
                time.sleep(.05)
        except Exception as exc:
            self.io.drive(0,0)
            self.agent.fail('Physical runtime error: '+str(exc))
            print('[STOPPED]',str(exc))
        finally:
            self.running=False
            self.io.drive(0,0)
            log.close()

    def close(self):
        if self.agent.route and self.agent.state not in ('FAILED','RECOVERY_HOLD'):
            self.agent.fail('Operator closed physical controller; physical recovery required')
        self.running=False
        if hasattr(self,'thread'):self.thread.join(timeout=3)
        self.io.close()
        if hasattr(self,'client'):
            self.client.disconnect()
            self.client.loop_stop()
        print('Physical controller stopped; existing ROS terminals unchanged')
