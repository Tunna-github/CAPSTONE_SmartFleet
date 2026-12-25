"""Warehouse Layout V2 for the isolated 8097 simulation."""
import hashlib
import json
from itertools import zip_longest


ROWS, COLUMNS = 18, 28
ROAD_ROWS = (3, 7, 11, 15)
ROAD_COLUMNS = (0, 6, 13, 20, 27)
BAY_ENTRIES = (3, 9, 16, 23)
LAYOUT_NAME = "Warehouse Layout V2"
CENTRAL_CROSSING = "Warehouse V2 · Central crossing"
# The shortest one-way road circuit has seven checkpoints. Keep one free
# by admitting at most six missions from the demo scheduler at a time.
MAX_ACTIVE_MISSIONS = 6


def apron(entry, near, far, size, side=-1):
    columns = [entry + index * side for index in range(4)]
    return ([(near, col) for col in columns] + [(far, col) for col in reversed(columns)])[:size]


def build_layout():
    cells = [[{"type": "wall"} for _ in range(COLUMNS)] for _ in range(ROWS)]
    anchors, links = {}, []
    # Keep the original demo station bindings usable. QR1 is the central junction.
    road_ids = iter(range(9, 250))
    station_ids = iter((0, 2, 3, 4, 5, 6, 7, 8))

    def checkpoint(point, name, role="NAVIGATION", *, crossing=False, qr=None):
        row, col = point
        if qr is None:
            qr = next(road_ids)
        if point in anchors:
            raise ValueError(f"Overlapping warehouse checkpoint at {point}")
        anchors[point] = dict(arucoId=qr, row=row, col=col, markerYawDeg=0,
                              markerSizeM=.04, operationalRole=role)
        cells[row][col] = dict(type="qr", label=f"QR{qr}", arucoId=qr, markerYawDeg=0,
                               markerSizeM=.04, isIntersection=crossing, operationalRole=role,
                               displayName=name)

    def lane(points, *, shared=False):
        for start, end in zip(points, points[1:]):
            links.append([anchors[start]["arucoId"], anchors[end]["arucoId"]])
            if shared:
                links.append([anchors[end]["arucoId"], anchors[start]["arucoId"]])
            r1, c1 = start
            r2, c2 = end
            for row in range(min(r1, r2), max(r1, r2) + 1):
                for col in range(min(c1, c2), max(c1, c2) + 1):
                    if cells[row][col]["type"] == "wall":
                        cells[row][col] = {"type": "floor"}

    for horizontal, row in enumerate(ROAD_ROWS):
        path = []
        for col in sorted((*ROAD_COLUMNS, *BAY_ENTRIES)):
            central = (row, col) == (11, 13)
            corner = row in (3, 15) and col in (0, 27)
            checkpoint((row, col), CENTRAL_CROSSING if central else f"East-west aisle {horizontal + 1}",
                       crossing=col in ROAD_COLUMNS and not corner, qr=1 if central else None)
            path.append((row, col))
        lane(path if horizontal % 2 == 0 else path[::-1])

    for vertical, col in enumerate(ROAD_COLUMNS):
        path = [(row, col) for row in ROAD_ROWS]
        for before, after in zip(ROAD_ROWS, ROAD_ROWS[1:]):
            if vertical in (0, 4) and before != 7:
                continue  # A corner already gives the adjacent junction a separate exit checkpoint.
            point = ((before + after) // 2, col)
            checkpoint(point, f"North-south aisle {vertical + 1}")
            path.append(point)
        path.sort()
        lane(path[::-1] if vertical in (0, 2) else path)

    def bays(root, points, name, *, legacy=False):
        for index, point in enumerate(points, 1):
            qr = next(station_ids, None) if legacy else None
            checkpoint(point, f"{name} · {index:02}", "TRANSFER", qr=qr)
        lane([root, *points], shared=True)
        return [anchors[point]["arucoId"] for point in points]

    start_groups, end_groups = [], []
    for band, (upper, lower) in enumerate(zip(ROAD_ROWS, ROAD_ROWS[1:])):
        mid = upper + 2
        for block, col in enumerate(BAY_ENTRIES):
            name = f"Storage {chr(ord('A') + band * 4 + block)}"
            start_groups.append(bays((upper, col), [
                (upper + 1, col), (upper + 1, col - 1), (upper + 1, col - 2),
                (mid, col - 2), (lower - 1, col - 2), (lower - 1, col - 1),
            ], name + " staging"))
            end_groups.append(bays((lower, col), [
                (lower - 1, col), (lower - 1, col + 1), (lower - 1, col + 2),
                (mid, col + 2), (mid, col + 1), (mid, col),
            ], name + " handover"))

    # Pair different storage blocks on the same band to load more than one aisle.
    targets = [end_groups[index // 4 * 4 + (index + 2) % 4] for index in range(len(end_groups))]
    for block, (col, size, name) in enumerate(zip(BAY_ENTRIES, (8, 8, 8, 4),
                                                 ("Inbound", "Packing", "Sorting", "Outbound"))):
        start_groups.append(bays((15, col), apron(col, 16, 17, size, side=1 if block >= 2 else -1),
                                 "Service staging" if block == 3 else "Robot staging"))
        targets.append(bays((3, col), apron(col, 2, 1, size), name, legacy=True))

    for index, col in enumerate((13, 20, 27), 1):
        checkpoint((16, col), f"Charging bay {index}", "CHARGING")
        lane([(15, col), (16, col)], shared=True)

    crossings = [a["arucoId"] for (row, col), a in anchors.items() if cells[row][col]["isIntersection"]]
    manifest = dict(sceneId="smartfleet-warehouse-v2", warehouseId=1, anchors=list(anchors.values()),
                    corridors=links, directedLinks=True, intersections=crossings,
                    markerDictionary="DICT_4X4_250", robots=[])
    manifest["worldSha256"] = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
    document = dict(rows=ROWS, columns=COLUMNS, cells=cells,
                    links=[[f"QR{a}", f"QR{b}"] for a, b in links], directedLinks=True,
                    markerDictionary=manifest["markerDictionary"])
    paired_groups = [tuple(zip(starts, reversed(ends))) for starts, ends in zip(start_groups, targets)]
    schedule = [(group, pair) for wave in zip_longest(*paired_groups) for group, pair in enumerate(wave)
                if pair is not None]
    return manifest, document, schedule


MANIFEST, DOCUMENT, SCHEDULE = build_layout()
MAX_ROBOTS = len(SCHEDULE)


def warehouse_layout():
    return MANIFEST, DOCUMENT


def robot_bays(index):
    return SCHEDULE[index][1]


def central_closure():
    by_coordinate = {(a["row"], a["col"]): a["arucoId"] for a in MANIFEST["anchors"]}
    return {frozenset((by_coordinate[(row, 13)], 1)) for row in (9, 13)}
