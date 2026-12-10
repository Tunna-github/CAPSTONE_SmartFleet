# Local PostgreSQL and database snapshots

Each Docker host runs its own PostgreSQL database. Open the same host's web address when several operators need to see the same live tasks and robot locations. Snapshots transfer data at a point in time between hosts. Data entered separately on two hosts must be reconciled before publishing a new shared snapshot.

## Set up another computer

Start Docker Desktop and copy the full SmartFleet `.sql` file to Downloads. Open PowerShell in the repository and use Python 3 to import the SQL file directly without a key.

```powershell
git pull --ff-only
python tools/local_database.py import "$env:USERPROFILE\Downloads\smartfleet-local-2026-12-10-full.sql" --start
```

Replace the filename if your export has a different name. The command starts PostgreSQL, the backend and the web app and checks [http://localhost:8080](http://localhost:8080). Sign in with an account from the SQL file.

Import verifies the restored tables in a new volume and retains the previous database. It can restart an idle local backend with MQTT workers and AUTO dispatch already disabled. If Webots or a backend with robot control is running, finish or recover the work and stop those services safely before importing. MQTT workers and AUTO dispatch start disabled after import.

The imported copy keeps the selected map. Navigation reservations and robot journals are stored per host or device. For local map management, run `python tools/map_switch_worker.py` on the Docker host. If a host command needs to log in, set its `DEMO_*_PASSWORD` in the private `.env` to the corresponding account password from the imported database.

## Export a SQL file for another computer

Finish or recover active work before exporting, then run:

```powershell
python tools/local_database.py export
```

Copy the file from the path printed by the command. Send it privately because it contains live account and warehouse data.

## Optional encrypted snapshots in Git

Choose one host as the source for each release. Share the snapshot key separately from the repository. This is optional when transferring a SQL file directly.

```powershell
# Write a private, restorable SQL file and update the encrypted Git file.
python tools/local_database.py export --git

# After committing any intended code changes, publish the snapshot and push the current branch.
python tools/local_database.py export --publish
```

The publish command commits only the snapshot file, then pushes the current branch to its configured upstream. A plain `git push` sends existing commits. On another computer, pull the new commit and run the import sequence to select its updated snapshot.
