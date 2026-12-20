"""Host-only per-map state handling. Never edits physical robot state."""
import json
import re
import subprocess
from aiven_support import ROOT, private_dir

CODES = ('R01', 'R02', 'R04', 'R05')


def docker(*args, data=None):
    result = subprocess.run(['docker', *args], cwd=ROOT, input=data, capture_output=True)
    if result.returncode:
        raise RuntimeError('Map runtime operation failed: ' + result.stderr.decode('utf-8', 'replace')[-800:])
    return result.stdout.decode('utf-8', 'replace').strip()


def volume_name(value):
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]+', value or ''):
        raise ValueError('Invalid map runtime volume')
    return value


def backend_volumes(cfg, source, target, run):
    """Keep Map 1 checkpoints in its original volume while Map 2 is active."""
    current = volume_name(cfg['AIVEN_BACKEND_VOLUME'])
    source_key = 'AIVEN_' + source.upper() + '_BACKEND_VOLUME'
    target_key = 'AIVEN_' + target.upper() + '_BACKEND_VOLUME'
    if cfg.get(source_key, current) != current:
        raise RuntimeError('Selected backend volume differs from its retained map identity')
    destination = volume_name(cfg.get(target_key) or 'smartfleet-aiven-backend-' + run)
    if destination == current:
        raise RuntimeError('Two maps cannot share navigation occupancy state')
    # A retained volume must exist: never silently replace physical occupancy
    # with an empty volume if Docker data was lost.
    if cfg.get(target_key):
        docker('volume', 'inspect', destination)
    return {source_key: current, target_key: destination}, destination


def validate_navigation(document, physical_codes=()):
    if not isinstance(document, dict):
        raise ValueError('Invalid retained navigation state')
    for lock in document.get('intersectionLocks', []):
        if lock.get('blocked') or lock.get('grantedRobotCode'):
            raise RuntimeError('Retained intersection lock requires recovery before changing maps')
    for code, occupancy in document.get('robotOccupancies', {}).items():
        if occupancy.get('nextArUcoId') is not None and code not in physical_codes:
            raise RuntimeError('Retained corridor claim for ' + code + ' requires recovery')


def inspect_backend(volume, image, physical_codes=()):
    volume_name(volume)
    code = """import json,pathlib
p=pathlib.Path('/state')
out={}
for name in ('navigation-state.json','qr-demo-state.json'):
 f=p/name
 if f.exists():out[name]=json.loads(f.read_text())
print(json.dumps(out))
"""
    data = json.loads(docker('run', '--rm', '--network', 'none', '-v', volume + ':/state:ro',
                             '--entrypoint', 'python3', image, '-c', code))
    if 'navigation-state.json' in data:
        validate_navigation(data['navigation-state.json'], physical_codes)
    return data


def clean_virtual_state(data, physical_codes=()):
    # Copy first; preserve all non-virtual keys, configurations, task routes,
    # physical camera checkpoints and static occupancy exactly.
    cleaned = json.loads(json.dumps(data))
    nav = cleaned.get('navigation-state.json', {})
    validate_navigation(nav, physical_codes)
    for key in CODES:
        nav.get('robotOccupancies', {}).pop(key, None)
        nav.get('pendingPlacements', {}).pop(key, None)
        cleaned.get('qr-demo-state.json', {}).get('robotPositions', {}).pop(key, None)
    return cleaned


def prepare_backend(volume, image, data, label, physical_codes=()):
    private_dir().joinpath('runtime-before-' + label + '.json').write_text(json.dumps(data, indent=2), encoding='utf-8')
    cleaned = clean_virtual_state(data, physical_codes)
    code = """import json,pathlib,sys,os
p=pathlib.Path('/state')
for name,value in json.load(sys.stdin).items():
 if name not in ('navigation-state.json','qr-demo-state.json'):raise ValueError('Unexpected runtime file')
 target=p/name;temp=target.with_suffix('.map-switch.tmp')
 with temp.open('w') as f:json.dump(value,f);f.flush();os.fsync(f.fileno())
 if target.exists():
  st=target.stat();os.chown(temp,st.st_uid,st.st_gid)
 else:os.chown(temp,1654,1654)
 os.replace(str(temp),str(target))
"""
    docker('run', '--rm', '-i', '--user', '0', '--network', 'none', '-v', volume + ':/state', '--entrypoint', 'python3', image,
           '-c', code, data=json.dumps(cleaned).encode())
    return cleaned


def ensure_simulator_safe(volume, image, stopped_jobs=()):
    code = """import json,pathlib,sys
p=pathlib.Path('/state')
jobs=json.load(sys.stdin)
for code in ('R01','R02','R04','R05'):
 if (p/('.smartfleet-safety-'+code+'.json')).exists():raise RuntimeError('Recover retained simulation safety journal for '+code)
 f=p/('.smartfleet-charging-'+code+'.json')
 if f.exists():
  data=json.loads(f.read_text())
  if data and data.get('state')!='COMPLETED' and not any(str(j['id'])==data.get('chargingJobId') and j['generation']==data.get('generation') and j['state']=='PAUSED' and j.get('stopAcknowledgedAt') and data.get('state')=='PAUSED' for j in jobs):raise RuntimeError('Recover retained simulation charging journal for '+code)
"""
    docker('run', '--rm', '-i', '--network', 'none', '-v', volume_name(volume) + ':/state:ro', '--entrypoint', 'python3', image, '-c', code,
           data=json.dumps(list(stopped_jobs)).encode())


def starting_layout(manifest, map_document, retained, warehouse, target):
    occupied = set()
    for code, o in retained.get('navigation-state.json', {}).get('robotOccupancies', {}).items():
        if code not in CODES:
            occupied.add(o['currentArUcoId'])
            if o.get('nextArUcoId') is not None: occupied.add(o['nextArUcoId'])
    occupied.update(qr for code, qr in retained.get('qr-demo-state.json', {}).get('robotPositions', {}).items() if code not in CODES)
    codes = [r['code'] for r in manifest['robots']]
    if target == 'map2':
        bays = sorted(a['arucoId'] for a in manifest['anchors'] if a.get('operationalRole') == 'CHARGING')
        if len(bays) != len(codes) or occupied.intersection(bays) or set(bays).intersection(manifest['intersections']):
            raise RuntimeError('Map 2 requires one unoccupied charging bay per simulation robot')
        # The four bay exits face +world X (heading 180 on this map).
        slots = [dict(robotCode=code, enabled=True, arucoId=qr, headingDeg=180)
                 for code, qr in zip(codes, bays)]
        return dict(sceneId=manifest['sceneId'], worldSha256=manifest['worldSha256'], warehouseId=warehouse,
                    mapRevision=map_document['revision'], placementKind='MAP2_CHARGING_START',
                    request=dict(expectedMapKey=target, expectedMapRevision=map_document['revision'], robots=slots))
    candidates = sorted(a['arucoId'] for a in manifest['anchors'] if a['arucoId'] not in occupied
                        and a['arucoId'] not in manifest['intersections'] and a.get('operationalRole') != 'CHARGING')
    if len(candidates) < len(codes):
        raise RuntimeError('Not enough unoccupied start checkpoints; physical reservations retained')
    return dict(sceneId=manifest['sceneId'], worldSha256=manifest['worldSha256'], warehouseId=warehouse,
                mapRevision=map_document['revision'], request=dict(expectedMapKey=target,
                    expectedMapRevision=map_document['revision'], robots=[dict(robotCode=c, enabled=True,
                        arucoId=candidates[i], headingDeg=0) for i, c in enumerate(codes)]))


def write_layout(volume, image, envelope):
    code = """import pathlib,sys,os
p=pathlib.Path('/state/demo-layout.json');temp=p.with_suffix('.tmp')
with temp.open('w') as f:f.write(sys.stdin.read());f.flush();os.fsync(f.fileno())
os.replace(str(temp),str(p))
"""
    docker('run', '--rm', '-i', '--network', 'none', '-v', volume_name(volume) + ':/state', '--entrypoint', 'python3', image,
           '-c', code, data=json.dumps(envelope).encode())


def copy_batteries(image, sources, destination):
    """Carry measured simulation state forward, without copying motion journals."""
    code="""import json,pathlib,sys
p=pathlib.Path('/state');out={}
for robot in json.load(sys.stdin):
 f=p/('.smartfleet-battery-'+robot+'.json')
 if f.exists():
  data=json.loads(f.read_text())
  if data.get('robotCode')!=robot:raise ValueError('Battery journal identity mismatch')
  out[f.name]=data
print(json.dumps(out))
"""
    saved={}
    for volume,codes in sources:
        if volume:
            saved.update(json.loads(docker('run','--rm','-i','--network','none','-v',volume_name(volume)+':/state:ro',
                '--entrypoint','python3',image,'-c',code,data=json.dumps(codes).encode())))
    write="""import pathlib,json,sys
p=pathlib.Path('/state')
for name,data in json.load(sys.stdin).items():
 if not name.startswith('.smartfleet-battery-') or '/' in name:raise ValueError('Invalid battery filename')
 (p/name).write_text(json.dumps(data))
"""
    docker('run','--rm','-i','--network','none','-v',volume_name(destination)+':/state',
           '--entrypoint','python3',image,'-c',write,data=json.dumps(saved).encode())
