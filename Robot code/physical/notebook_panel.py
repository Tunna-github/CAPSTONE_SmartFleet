"""Notebook-only status/preview panel. Does not authorize motion."""
import html
import threading
from auto_heading import HEADING_FRAMES, HEADING_NAMES, map_supports_heading
from protocol import HEADINGS
import time

from line_vision import MOVING_MARKER_AGE, STILL_MARKER_AGE


def aruco_status(sample, diagnostics, required, confirmed=None):
    """UI-only separation of recent camera reads and live controller evidence."""
    latest, last_read = diagnostics
    visible = [(ident, marker) for ident, marker in sorted(sample.get('markers', {}).items())
               if marker.get('visible', True)]
    live = ', '.join('QR{} ({}/{} frames)'.format(ident, marker['stableFrames'], required)
                     for ident, marker in visible) or 'none'
    max_age = STILL_MARKER_AGE if sample.get('stationary') else MOVING_MARKER_AGE
    if not latest or not 0 <= sample['t']-latest['stamp'] < max_age:
        detail = 'No fresh scan result'
    elif latest['conflict']:
        detail = 'Ambiguous markers in latest scan'
    elif not latest['ids']:
        detail = 'Latest scan returned no ID'
    elif not latest['closeIds']:
        detail = 'Decoded marker outside checkpoint range'
    elif not visible:
        detail = 'No current checkpoint evidence'
    elif not sample.get('stationary'):
        detail = 'Waiting for the robot to stop'
    elif (any(marker['stableFrames'] >= required for _, marker in visible)
          if confirmed is None else confirmed):
        detail = 'Stationary frames confirmed'
    else:
        detail = 'Waiting for another stationary frame'
    recent = ''
    if last_read:
        age = max(0, sample['t']-last_read['stamp'])
        if live == 'none' and age < .8 and last_read.get('closeIds') and not latest.get('conflict'):
            live = ', '.join('QR{}'.format(ident) for ident in last_read['closeIds']) + ' (waiting for fresh scan)'
        recent = 'Last camera read: {} · {:.1f}s ago ({})'.format(
            ', '.join('QR{}'.format(ident) for ident in last_read['ids']), age, last_read['method'])
    return live, detail, recent


def show(agent, existing=None):
    import ipywidgets as w
    from IPython.display import display
    if existing is None:
        camera=w.Image(format='jpeg',width=640,height=480)
        status=w.HTML()
        stop=w.Button(description='STOP controller',button_style='danger',icon='stop')
    else:
        status,camera,stop=existing[:3]
        # Rebind our existing panel after a scoped controller reload in Jupyter.
        for handler in list(stop._click_handlers.callbacks):
            stop.on_click(handler,remove=True)
    if existing is not None and len(existing)==5:
        next_qr,confirm=existing[3:]
        for handler in list(confirm._click_handlers.callbacks):
            confirm.on_click(handler,remove=True)
    else:
        next_qr=w.Text(description='Next QR',placeholder='e.g. 1',layout=w.Layout(width='165px'))
        confirm=w.Button(description='Confirm facing next QR',layout=w.Layout(width='210px'),disabled=True)
        controls=w.HBox([next_qr,confirm],layout=w.Layout(display='flex' if agent.agent.line_demo else 'none'))
        display(w.VBox([status,camera,controls,stop]) if existing is None else controls)

    def confirm_direction(_):
        try:
            next_checkpoint=int(next_qr.value.strip())
        except ValueError:
            agent.direction_confirmation='Enter the number of the next QR checkpoint.'
            return
        agent.request_direction_confirmation(agent.agent.current,next_checkpoint)

    confirm.on_click(confirm_direction)
    stop.on_click(lambda _:agent.close())
    def update():
        last_preview = None
        while True:
            try:
                a=agent.agent
                sample=agent.io.sample()
                line=sample.get('line',{})
                now = sample['t']
                if a.line_demo:
                    fresh = not sample.get('markerConflict') and any(
                        a.at(ident, sample, now) for ident in sample.get('markers', {}))
                    ids, detail, recent = aruco_status(sample, agent.io.marker_diagnostics,
                                                       agent.io.p.get('markerConfirmFrames', 2), fresh)
                    aruco_details = ' · ' + html.escape(detail) + ('<br>' + html.escape(recent) if recent else '')
                else:
                    ids = ', '.join(map(str, sample.get('markers', {}))) or 'none'
                    aruco_details = ''
                line_visible = line.get('visible') and 0 <= now-line.get('t', -1e9) < .30
                error=agent.io.fault or a.error or ''
                warning=getattr(a,'communication_warning',None) or ''
                direction_confirmation=agent.direction_confirmation
                heading_status = ''
                if a.heading_mode != 'OFF':
                    markers = sample.get('markers', {})
                    checkpoint = next(iter(markers)) if len(markers) == 1 else None
                    display = sample.get('autoHeadingDisplay', {})
                    observation = a.heading_evidence(display.get('id'), sample, now, display=True)
                    reason = sample.get('headingDiagnostics', {}).get('reason')
                    if observation and observation['confirmed']:
                        direction = observation['direction']
                        fresh = a.heading_evidence(observation['id'], sample, now) is not None
                        detail = '{} ({}°) · {} · {}'.format(
                            HEADING_NAMES[direction], HEADINGS[direction],
                            'Confirmed {}/{}'.format(observation['frames'], HEADING_FRAMES) if fresh
                            else 'Holding display · awaiting fresh evidence', observation['method'])
                    elif observation:
                        detail = 'UNKNOWN · Collecting verified frames ({}/{})'.format(observation['frames'], HEADING_FRAMES)
                    elif checkpoint is not None and a.map and not map_supports_heading(a.map, checkpoint):
                        detail = 'UNKNOWN · Map marker orientation is incompatible'
                    elif a.state != 'IDLE':
                        detail = 'Idle checkpoint scanning only'
                    else:
                        detail = 'UNKNOWN · ' + (reason.replace('_', ' ') if reason
                                                  else 'Waiting for fresh, agreeing camera frames')
                    heading_status = '<p>AutoHeading ({}) · {}</p>'.format(a.heading_mode, html.escape(detail))
                    if a.heading_mode == 'ACTIVE':
                        direction_confirmation = a.heading_rejection or 'Camera confirms direction automatically.'
                blocker = a.task_start_blocker(sample, now)
                task_intake = 'Ready to accept' if blocker is None else blocker
                confirm.disabled = not (agent.running and a.can_confirm_direction(sample, now))
                next_qr.disabled = a.heading_mode == 'ACTIVE'
                status.value=('<h3>JetRacer '+html.escape(a.code)+'</h3><p>MQTT: '+('connected' if a.connected else 'disconnected')+
                    ' · Backend READY acknowledged: '+('yes' if a.ready else 'no')+' · State: <b>'+html.escape(a.state)+
                    '</b></p><p>Task intake: <b>'+html.escape(task_intake)+'</b></p><p>Visible ArUco: <b>'+ids+
                    '</b>'+aruco_details+'</p>'+heading_status+'<p>Last checkpoint: '+str(a.current)+' · Line: '+('visible' if line_visible else 'not visible')+
                    ' · Battery: '+str(sample.get('batteryPercent','?'))+'%</p><p>Task: '+str(a.route.get('taskId') if a.route else 'waiting for next task')+
                    '</p><p style="color:#dc2626">'+html.escape(error)+'</p><p style="color:#b45309">'+html.escape(warning)+
                    '</p><p>'+html.escape(direction_confirmation)+'</p><p>Create/assign a MANUAL task on SmartFleet. Use web Pause to keep the same task; STOP controller ends this controller session.</p>')
                diagnostics=getattr(agent.io,'diagnostics',None)
                preview=diagnostics.preview if diagnostics else getattr(agent.io,'preview_jpeg',b'')
                if preview and preview is not last_preview:
                    camera.value = last_preview = preview
                if not agent.running:break
                time.sleep(.5)
            except Exception as ex:
                status.value='<p>'+html.escape(str(ex))+'</p>'
                break
    thread=threading.Thread(target=update)
    thread.daemon=True
    thread.start()
    return status,camera,stop,next_qr,confirm
