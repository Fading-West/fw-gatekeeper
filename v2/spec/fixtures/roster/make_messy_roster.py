"""Writes messy-roster.xlsx: a small, synthetic worker list shaped like a real export (title rows above the headings,
"Last, First" names, numeric IDs, a blank row, an exact duplicate, a second sheet). Used by the xlsx reader test and
scripts/e2e-roster-import.mjs. Regenerate: uv run --with openpyxl==3.1.5 python spec/fixtures/roster/make_messy_roster.py
"""
import datetime
from pathlib import Path

from openpyxl import Workbook

wb = Workbook()
ws = wb.active
ws.title = "Roster"
ws["A1"] = "Main Plant - Employee Roster"
ws.merge_cells("A1:D1")
ws["A2"] = "Exported 12/15/2026"
ws.append([])
ws.append(["Emp #", "Name (Last, First)", "Dept.", "Start date"])
rows = [
    (1001, "Bell, Marcus", "Paint", datetime.date(2024, 3, 4)),  # existing worker (E1001, Framing): department change
    (1015, "Delgado, Rosa", "Paint", datetime.date(2025, 6, 2)),
    None,  # blank row
    (1016, "Nguyen,  Linh", "framing", None),  # department in another case
    (1017.0, "Park, Jae", "Paint & Finish", None),  # float ID
    (1015, "Delgado, Rosa", "Paint", datetime.date(2025, 6, 2)),  # exact duplicate
    (123456789012, "Okafor, Sam", "Yard", None),  # long numeric ID
    (None, "O'Brien, Kate", None, None),  # no ID, no department
    ("  1019 ", "  Haddad ,  Omar ", "Paint", None),  # ID typed as text, extra spaces
]
for r in rows:
    ws.append(list(r) if r else [])
notes = wb.create_sheet("Notes")
notes["A1"] = "Badges reissued in November."
wb.save(Path(__file__).with_name("messy-roster.xlsx"))
