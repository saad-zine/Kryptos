import re

from training.handwritten_eval import build

src = open("training/gen_moroccan.py", encoding="utf8").read()


def grab(name: str) -> set[str]:
    m = re.search(name + r" = \[(.*?)\]", src, re.S)
    return set(re.findall(r'"([^"]+)"', m.group(1)))


vocab = set()
for name in ["FIRST_NAMES", "LAST_NAMES", "CITIES", "STREETS", "ORGS"]:
    vocab |= {v.lower() for v in grab(name)}

rows = build()
overlap = []
for row in rows:
    for span in row["spans"]:
        value = row["text"][span["start"] : span["end"]].lower()
        if value in vocab:
            overlap.append((span["label"], value))

print("rows", len(rows), "spans", sum(len(r["spans"]) for r in rows))
print("overlap", len(overlap))
for item in overlap:
    print(" ", item)
