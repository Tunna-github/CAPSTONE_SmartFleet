"""Check the additive energy schema; --apply installs it after an idle-owner check and verified backup."""
import argparse
import json
from aiven_support import ROOT, sql, backup, pg_command


def status():
    result=sql('''BEGIN READ ONLY;
SELECT json_build_object('database',current_database(),
 'schemaReady',to_regclass('"RobotEnergyStates"') IS NOT NULL AND to_regclass('"MissionEnergyEstimates"') IS NOT NULL AND to_regclass('"SimulationRechargeRequests"') IS NOT NULL,
 'activeAssignments',(SELECT count(*) FROM "TaskAssignments" WHERE "AssignmentStatus"='ACTIVE'),
 'unfinishedMissions',(SELECT count(*) FROM "Missions" WHERE "MissionStatus" NOT IN ('COMPLETED','FAILED','ABORTED','CANCELLED')),
 'unfinishedCharging',(SELECT count(*) FROM "ChargingJobs" WHERE "State"<>'COMPLETED'),
 'sceneTransition',(SELECT "ActiveRequestId" FROM "MapSwitchControl" WHERE "Id"=1),
 'coordinatorRunning',EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=490 AND objid=20261128 AND objsubid=2 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())));
COMMIT;''')
    return json.loads(next(line for line in result.splitlines() if line.startswith('{')))


def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--apply',action='store_true');args=parser.parse_args()
    current=status();print(json.dumps(current))
    if not args.apply or current['schemaReady']:return
    if current['coordinatorRunning'] or current['activeAssignments'] or current['unfinishedMissions'] or current['unfinishedCharging'] or current['sceneTransition']:
        raise SystemExit('Finish/recover missions and charging, confirm all robots stopped, and normally stop the selected backend before applying. No session was terminated.')
    saved=backup('before-energy-planning-schema');pg_command('pg_restore',['--list'],input=saved.read_bytes())
    script=(ROOT/'Database/20261129_energy_planning.sql').read_text(encoding='utf-8')
    guard='''DO $$ BEGIN
 IF NOT pg_try_advisory_xact_lock(490,20261128) THEN RAISE EXCEPTION 'A backend acquired coordinator ownership; retry during safe downtime'; END IF;
 IF EXISTS(SELECT 1 FROM "TaskAssignments" WHERE "AssignmentStatus"='ACTIVE') OR EXISTS(SELECT 1 FROM "ChargingJobs" WHERE "State"<>'COMPLETED') OR EXISTS(SELECT 1 FROM "Missions" WHERE "MissionStatus" NOT IN ('COMPLETED','FAILED','ABORTED','CANCELLED')) OR EXISTS(SELECT 1 FROM "MapSwitchControl" WHERE "ActiveRequestId" IS NOT NULL) THEN RAISE EXCEPTION 'Fleet state changed; migration cancelled'; END IF;
 END $$;
'''
    script=script.replace('BEGIN;','BEGIN;\n'+guard,1)
    sql(script)
    print('Additive energy schema installed; archive verified and retained privately:',saved.name)


if __name__=='__main__':main()
