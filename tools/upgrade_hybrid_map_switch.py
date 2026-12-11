"""Preserve the actual current backend volume when enabling per-map runtime selection.

Run on the chosen Docker host with an idle/recovered fleet. No database rows,
containers, robot controllers or volumes are changed by this configuration step.
"""
import json
import os
import time
from aiven_support import ROOT, read_env, update_env, private_dir, sql
from map_switch_runtime import docker


def main():
    cfg=read_env()
    # A config migration must not silently recreate a coordinator mid-mission.
    status=json.loads(sql('''SELECT json_build_object('active',
      (SELECT count(*) FROM "TaskAssignments" WHERE "AssignmentStatus"='ACTIVE'),
      'missions',(SELECT count(*) FROM "Missions" WHERE "MissionStatus" NOT IN ('COMPLETED','FAILED','ABORTED')),
      'gate',(SELECT "ActiveRequestId" FROM "MapSwitchControl" WHERE "Id"=1),
      'map',(SELECT "Key" FROM "MapDeploymentProfiles" WHERE "IsSelected"));'''))
    if status['active'] or status['missions'] or status['gate'] or status['map']!=cfg['AIVEN_MAP_KEY']:
        raise SystemExit('Finish/recover fleet work and verify the selected map before upgrading configuration')
    ids=docker('compose','ps','-aq','backend').splitlines()
    if len(ids)!=1:raise SystemExit('Expected the existing backend container; do not initialize a replacement runtime')
    info=json.loads(docker('inspect',ids[0]))[0]
    mounts=[m for m in info['Mounts'] if m['Destination']=='/app/App_Data' and m['Type']=='volume']
    if len(mounts)!=1:raise SystemExit('Expected one existing backend state volume')
    volume=mounts[0]['Name']
    key='AIVEN_'+cfg['AIVEN_MAP_KEY'].upper()+'_BACKEND_VOLUME'
    if cfg.get(key,volume)!=volume:raise SystemExit('Retained per-map volume differs; inspect before migration')
    files=cfg['COMPOSE_FILE'].split(cfg.get('COMPOSE_PATH_SEPARATOR',os.pathsep))
    if 'compose.aiven.yaml' not in files:raise SystemExit('This upgrade requires the existing Aiven deployment')
    # The physical overlay historically replaced /app/App_Data after Aiven.
    # Load Aiven last and point it at that SAME actual volume, retaining R03.
    files=[f for f in files if f!='compose.aiven.yaml']+['compose.aiven.yaml']
    saved=private_dir()/('env-before-hybrid-map-upgrade-'+time.strftime('%Y%m%d-%H%M%S'))
    saved.write_bytes((ROOT/'.env').read_bytes())
    update_env({key:volume,'AIVEN_BACKEND_VOLUME':volume,
                'COMPOSE_FILE':cfg.get('COMPOSE_PATH_SEPARATOR',os.pathsep).join(files)})
    print('Saved private configuration backup. The existing backend volume is retained; no robot/database state changed.')
    print('Build matching backend/web images, then recreate only those services when the physical fleet is safely stopped.')


if __name__=='__main__':main()
