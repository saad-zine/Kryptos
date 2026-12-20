"""Hand-written Moroccan examples with names, cities and streets NOT in the generator.

Gold spans are located by searching for each PII string, so offsets stay exact.
Used to check generalisation beyond the synthetic distribution.

Every proper noun below was checked against gen_moroccan.py lists via check_overlap.py.
Structured values (phones, CIN, RIB, IBAN, dates, emails, zip codes) are generated
by the same rules, so they test format generalisation rather than vocabulary.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

# Proper nouns deliberately absent from FIRST_NAMES, LAST_NAMES, CITIES, STREETS, ORGS.
CASES = [
    ("Bonjour, je suis Chaima Boutaleb, habite à Jerada, 12 rue des Jasmins. Mon numéro: 0661 22 33 44.",
     [("Chaima", "FIRSTNAME"), ("Boutaleb", "LASTNAME"), ("Jerada", "CITY"), ("12", "BUILDINGNUMBER"), ("rue des Jasmins", "STREET"), ("0661 22 33 44", "PHONE")]),
    ("Facture envoyée à Anouar Belkacem (CIN: GH778812), email anouar.b@gmail.com.",
     [("Anouar", "FIRSTNAME"), ("Belkacem", "LASTNAME"), ("GH778812", "SSN"), ("anouar.b@gmail.com", "EMAIL")]),
    ("Le RIB du compte est 011 780 0000123456789012 34, titulaire Nouria El Fassihi.",
     [("011 780 0000123456789012 34", "BANKACCOUNT"), ("Nouria", "FIRSTNAME"), ("El Fassihi", "LASTNAME")]),
    ("Lkhedma f Boujdour, Rue des Figuiers n° 45, 46000, contact +212 7 12 34 56 78.",
     [("Boujdour", "CITY"), ("Rue des Figuiers", "STREET"), ("45", "BUILDINGNUMBER"), ("46000", "ZIPCODE"), ("+212 7 12 34 56 78", "PHONE")]),
    ("Né le 14/02/1984 à Zagora, Mourad Kabbaj travaille chez Attijariwafa bank of Africa.",
     [("14/02/1984", "DATEOFBIRTH"), ("Zagora", "CITY"), ("Mourad", "FIRSTNAME"), ("Kabbaj", "LASTNAME"), ("Attijariwafa bank of Africa", "ORGANIZATION")]),
    ("Merci de contacter Ilham Senhaji au 06 55 44 33 22 avant vendredi.",
     [("Ilham", "FIRSTNAME"), ("Senhaji", "LASTNAME"), ("06 55 44 33 22", "PHONE")]),
    ("Tinghir, avenue des Cèdres 7, Tinghir 45000. Contact : Nassim Berradaoui, nassim.b@hotmail.fr",
     [("Tinghir", "CITY"), ("avenue des Cèdres", "STREET"), ("7", "BUILDINGNUMBER"), ("Tinghir", "CITY"), ("Nassim", "FIRSTNAME"), ("Berradaoui", "LASTNAME"), ("nassim.b@hotmail.fr", "EMAIL")]),
    ("Ma carte nationale est AB112233 et mon nom est Rajae El Amraoui.",
     [("AB112233", "SSN"), ("Rajae", "FIRSTNAME"), ("El Amraoui", "LASTNAME")]),
    ("Le patient est Youness Bouchaib, né le 03-11-1978 à Azilal.",
     [("Youness", "FIRSTNAME"), ("Bouchaib", "LASTNAME"), ("03-11-1978", "DATEOFBIRTH"), ("Azilal", "CITY")]),
    ("Adresse de livraison : 19 Impasse du Jasmin, 80000 Smara.",
     [("19", "BUILDINGNUMBER"), ("Impasse du Jasmin", "STREET"), ("80000", "ZIPCODE"), ("Smara", "CITY")]),
    ("Pour le virement international, IBAN MA12 3456 7890 1234 5678 9012 3456 au nom de Soundous El Khattabi.",
     [("MA12 3456 7890 1234 5678 9012 3456", "IBAN"), ("Soundous", "FIRSTNAME"), ("El Khattabi", "LASTNAME")]),
    ("salam, ana smiti Tarek w kan3ich f Figuig, tqder tsift l tarek.figuig@iam.ma",
     [("Tarek", "FIRSTNAME"), ("Figuig", "CITY"), ("tarek.figuig@iam.ma", "EMAIL")]),
    ("CIN CD334455, délivrée à Assilah, titulaire Meryeme Znagui.",
     [("CD334455", "SSN"), ("Assilah", "CITY"), ("Meryeme", "FIRSTNAME"), ("Znagui", "LASTNAME")]),
    ("Employé : Hatim El Ghazali, service RH, téléphone 0537 12 34 56.",
     [("Hatim", "FIRSTNAME"), ("El Ghazali", "LASTNAME"), ("0537 12 34 56", "PHONE")]),
    ("Le bien est situé au 4, Rue des Artisans, 10000 Bouznika.",
     [("4", "BUILDINGNUMBER"), ("Rue des Artisans", "STREET"), ("10000", "ZIPCODE"), ("Bouznika", "CITY")]),
    ("Compte bancaire 145 010 0005556667778889 01, titulaire Nabila Cherif.",
     [("145 010 0005556667778889 01", "BANKACCOUNT"), ("Nabila", "FIRSTNAME"), ("Cherif", "LASTNAME")]),
    ("Date de naissance 29/09/2001, ville de naissance Bouarfa.",
     [("29/09/2001", "DATEOFBIRTH"), ("Bouarfa", "CITY")]),
    ("Merci d'écrire à wissal.kabbaj@menara.ma ou d'appeler le +212522334455.",
     [("wissal.kabbaj@menara.ma", "EMAIL"), ("+212522334455", "PHONE")]),
    ("Le responsable est Redouan El Mokri, CIN EF667788, basé à Oued Zem.",
     [("Redouan", "FIRSTNAME"), ("El Mokri", "LASTNAME"), ("EF667788", "SSN"), ("Oued Zem", "CITY")]),
    ("Adresse fiscale : 88 Avenue des Palais, 30000 Demnate.",
     [("88", "BUILDINGNUMBER"), ("Avenue des Palais", "STREET"), ("30000", "ZIPCODE"), ("Demnate", "CITY")]),
    ("Virement de 2500 MAD vers le RIB 190 780 0001112223334445 67.",
     [("190 780 0001112223334445 67", "BANKACCOUNT")]),
    ("Contact urgence : Saloua Ait Hammou, 06.11.22.33.44.",
     [("Saloua", "FIRSTNAME"), ("Ait Hammou", "LASTNAME"), ("06.11.22.33.44", "PHONE")]),
    ("Je soussigné, Hamid El Bachiri, né le 17/04/1966, déclare résider à Taounate.",
     [("Hamid", "FIRSTNAME"), ("El Bachiri", "LASTNAME"), ("17/04/1966", "DATEOFBIRTH"), ("Taounate", "CITY")]),
    ("Email : imane.bennouna@yahoo.fr — téléphone 0666778899.",
     [("imane.bennouna@yahoo.fr", "EMAIL"), ("0666778899", "PHONE")]),
    ("Le locataire est Asmaa El Fassihi, 12 Lotissement Ennakhil, 14000 Tifelt.",
     [("Asmaa", "FIRSTNAME"), ("El Fassihi", "LASTNAME"), ("12", "BUILDINGNUMBER"), ("Lotissement Ennakhil", "STREET"), ("14000", "ZIPCODE"), ("Tifelt", "CITY")]),
    ("CIN GH901234 au nom de Walid Benchekroun.",
     [("GH901234", "SSN"), ("Walid", "FIRSTNAME"), ("Benchekroun", "LASTNAME")]),
    ("Pour toute question, joindre Khadouj El Amraoui au +212 6 98 76 54 32.",
     [("Khadouj", "FIRSTNAME"), ("El Amraoui", "LASTNAME"), ("+212 6 98 76 54 32", "PHONE")]),
]


def build() -> list[dict]:
    rows = []
    for text, pii in CASES:
        spans = []
        cursor = 0
        for value, label in pii:
            start = text.find(value, cursor)
            if start < 0:
                raise SystemExit(f"not found: {value!r} in {text!r}")
            spans.append({"start": start, "end": start + len(value), "label": label})
            cursor = start + len(value)
        rows.append({"text": text, "spans": spans})
    return rows


if __name__ == "__main__":
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("training/data/handwritten.jsonl")
    rows = build()
    with out.open("w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(out, len(rows), sum(len(r["spans"]) for r in rows))
