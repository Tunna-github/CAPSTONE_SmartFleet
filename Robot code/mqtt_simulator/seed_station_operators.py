"""Create one Warehouse Operator per Map 1 station on the isolated 8096 demo stack.

Each station belongs to exactly one operator, so this moves QR0 and QR2-QR8 away
from the shared `operator` account. Safe to rerun; run it again after a database reset.
"""
from urllib.error import HTTPError

from demo_stack import ENV_FILE, api, DEMO_ACCOUNT_PASSWORD

ROLE = "Warehouse Operator"
STATION_QRS = (0, 2, 3, 4, 5, 6, 7, 8)


def main():
    cfg = dict(line.split("=", 1) for line in ENV_FILE.read_text(encoding="utf-8").splitlines() if "=" in line)
    token = api("auth/login", {"usernameOrEmail": "admin", "password": cfg["DEMO_ADMIN_PASSWORD"]})["accessToken"]
    users = {u["username"].lower(): u for u in api("users", token=token)}
    assignments = {row["stationId"]: row for row in api("operator-stations", token=token)}
    stations = {s["arucoId"]: s for s in api("warehouse-catalog", token=token)["stations"]
                if s.get("arucoId") is not None and s["usable"]}
    for qr in STATION_QRS:
        username = f"operatorQR{qr}map1"
        user = users.get(username.lower())
        if user is None:
            user = api("users", dict(username=username, email=f"{username.lower()}@smartfleet.demo",
                                     password=DEMO_ACCOUNT_PASSWORD, fullName=f"Operator QR{qr} Map 1",
                                     roles=[ROLE]), token)
            print(f"{username}: created")
        station = stations.get(qr)
        if station is None:
            print(f"{username}: QR{qr} is not a usable station on this map; no station assigned")
            continue
        existing = assignments.get(station["stationId"], {})
        if existing.get("userId") == user["userId"] and existing.get("isActive"):
            print(f"{username}: already assigned to QR{qr}")
            continue
        api(f"operator-stations/{station['stationId']}",
            dict(userId=user["userId"], isActive=True, canPickup=True, canDelivery=True,
                 expectedRevision=existing.get("revision", 0),
                 reason=f"Dedicated operator for QR{qr} on the isolated Map 1 demo."),
            token, method="PUT")
        print(f"{username}: assigned to QR{qr} (pickup + delivery)")


if __name__ == "__main__":
    try:
        main()
    except HTTPError as error:
        raise SystemExit(f"HTTP {error.code}: {error.read().decode(errors='replace')}")
