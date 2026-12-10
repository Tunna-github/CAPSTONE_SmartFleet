# Local PostgreSQL and database snapshots

Each Docker host runs its own PostgreSQL database. Open the same host's web address when several operators need to see the same live tasks and robot locations. Snapshots transfer data at a point in time between hosts. Data entered separately on two hosts must be reconciled before publishing a new shared snapshot.

## Set up another computer

Use Docker Desktop with Compose, Python 3, and GnuPG or Git for Windows. Obtain the existing team snapshot key through the team's private channel. Set its path for the current shell.

```powershell
$env:SMARTFLEET_SNAPSHOT_KEY_FILE = 'C:\private\smartfleet-team-key'
git pull --ff-only
python tools/setup_demo.py
docker compose stop backend webots
python tools/local_database.py import
docker compose up -d --build database mqtt backend web
```

If Compose has no containers yet, skip the stop command. Browse to http://localhost:8080 and sign in with an account from the imported snapshot. For host-side map change commands that sign in as Admin, Operator or Maintenance, set the corresponding `DEMO_*_PASSWORD` values privately in `.env` to the credentials already in the imported database.

Import restores schema, data and sequences into a new volume and verifies row counts for every table. Previous database volumes are retained. Import keeps the copied active map selection and preserves this machine's existing map runtime volumes. Live navigation reservations and JetRacer journals reside in per-host or per-device storage and require local commissioning before robot use. MQTT workers and AUTO dispatch start disabled after import. Confirm local robot state and configure the host MQTT interface before enabling movement. To enable the local map manager, run `python tools/map_switch_worker.py` on this Docker host.

## Export and push

Choose one host as the source for each release. Finish or recover active work before exporting. The private SQL file contains live account and warehouse data. Keep it outside Git and share the team key separately from the repository.

```powershell
# Write a private, restorable SQL file and update the encrypted Git file.
python tools/local_database.py export --git

# After committing any intended code changes, publish the snapshot and push the current branch.
python tools/local_database.py export --publish
```

The publish command commits only the snapshot file, then pushes the current branch to its configured upstream. A plain `git push` sends existing commits. On another computer, pull the new commit and run the import sequence to select its updated snapshot.
