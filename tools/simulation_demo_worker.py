"""Apply an idle virtual layout on the Docker host; never restart physical IO."""
import json
import subprocess
import time
import urllib.error
import urllib.request
from aiven_support import ROOT, backup, read_env, private_dir
from map_switch_state import progress, finish


def docker(*args, data=None):
    run = subprocess.run(['docker', *args], cwd=ROOT, input=data, capture_output=True)
    if run.returncode:
        raise RuntimeError('Docker simulation operation failed: ' + run.stderr.decode('utf-8', 'replace')[-1500:])
    return run.stdout.decode('utf-8', 'replace').strip()


def bridge(cfg, request_id, stage):
    request = urllib.request.Request('http://127.0.0.1:8080/api/v1/simulation/demo-layout/bridge/' + request_id + '/' + stage,
        data=b'{}', headers={'Content-Type': 'application/json', 'X-Simulation-Key': cfg['SIMULATION_BRIDGE_KEY']}, method='POST')
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def run_job(job):
    request_id = job['id']; stopped = False
    cfg = read_env()
    envelope = json.loads(job['payload'])
    try:
        # Inspect the actual service/volume instead of assuming the Compose
        # project name or substituting a new, empty simulator state volume.
        container = docker('compose', 'ps', '-aq', 'webots').splitlines()
        if len(container) != 1:
            raise RuntimeError('Expected exactly one commissioned Webots service container')
        info = json.loads(docker('inspect', container[0]))[0]
        if info['Config']['Labels'].get('com.docker.compose.service') != 'webots':
            raise RuntimeError('Unexpected simulation service')
        mounts = [m for m in info['Mounts'] if m['Destination'] == '/state' and m['Type'] == 'volume']
        if len(mounts) != 1 or mounts[0]['Name'] != cfg['AIVEN_SIMULATOR_VOLUME']:
            raise RuntimeError('Simulator state volume differs from selected deployment')
        volume = mounts[0]['Name']
        image = info['Config']['Image']
        label = json.loads(docker('image', 'inspect', image))[0]['Config'].get('Labels', {}) or {}
        if label.get('org.smartfleet.demo-layout') != 'v1':
            raise RuntimeError('Build the Webots image with demo-layout support first')
        progress(request_id, 'BACKING_UP', 'Saving and verifying a complete database backup before arranging virtual robots.')
        archive = backup('before-simulation-setup-' + request_id)
        progress(request_id, 'BACKING_UP', 'Database archive verified; checking retained simulator safety journals.', archive)
        # Read-only inspection; never delete a safety or unfinished charging
        # journal to make virtual placement succeed.
        check = """import json,pathlib
p=pathlib.Path('/state')
for code in ('R01','R02','R04','R05'):
 s=p/('.smartfleet-safety-'+code+'.json')
 if s.exists(): raise RuntimeError('Retained safety journal for '+code+' needs recovery')
 c=p/('.smartfleet-charging-'+code+'.json')
 if c.exists():
  data=json.loads(c.read_text())
  if data: raise RuntimeError('Retained charging journal for '+code+' needs recovery')
old=p/'demo-layout.json'
print(old.read_text() if old.exists() else 'null')
"""
        old = docker('run', '--rm', '--network', 'none', '-v', volume + ':/state:ro', '--entrypoint', 'python3', image, '-c', check)
        (private_dir() / ('simulation-layout-before-' + request_id + '.json')).write_text(old, encoding='utf-8')
        progress(request_id, 'STOPPING_WORLD', 'Stopping only Webots. Physical controllers, cargo and reservations remain unchanged.')
        # A failure after entering this stage must keep the shared gate closed.
        stopped = True
        docker('compose', 'stop', '-t', '20', 'webots')
        if json.loads(docker('inspect', container[0]))[0]['State']['Running']:
            raise RuntimeError('Webots did not stop')
        bridge(cfg, request_id, 'stopped')
        write = """import os,pathlib,sys
p=pathlib.Path('/state/demo-layout.json');temp=p.with_suffix('.tmp')
with temp.open('w') as f: f.write(sys.stdin.read());f.flush();os.fsync(f.fileno())
os.replace(str(temp),str(p))
"""
        docker('run', '--rm', '-i', '--network', 'none', '-v', volume + ':/state', '--entrypoint', 'python3', image, '-c', write,
               data=json.dumps(envelope).encode('utf-8'))
        selected = [r for r in envelope['request']['robots'] if r['enabled']]
        if selected:
            progress(request_id, 'STARTING_WORLD', 'Starting Webots with the selected virtual robots and QR headings.')
            docker('compose', 'up', '-d', '--no-deps', '--no-build', 'webots')
        progress(request_id, 'VERIFYING', 'Waiting for actual camera QR/heading and simulator pose; disabled simulations must remain absent.')
        deadline = time.monotonic() + (180 if selected else 30)
        while True:
            try:
                bridge(cfg, request_id, 'complete')
                return
            except urllib.error.HTTPError as ex:
                if ex.code != 409:
                    raise
                if time.monotonic() >= deadline:
                    detail = ex.read().decode('utf-8', 'replace')[:500]
                    raise RuntimeError('Camera/pose verification timed out: ' + detail)
            time.sleep(2)
    except Exception:
        finish(request_id, 'FAILED_HOLD' if stopped else 'FAILED',
               'Simulation setup needs inspection. Dispatch remains held; use Retry after correcting the host problem.' if stopped else
               'Virtual layout was not changed. Check the host log and retained safety journals.')
        raise
