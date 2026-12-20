"""Synthetic Moroccan PII dataset with exact character-level span labels.

Every example is assembled piece by piece, so the offsets of each PII span are
known by construction (no manual annotation, no real personal data).

Labels reuse the OpenMed privacy-filter label set so the fine-tuned model keeps
its existing output space:
  FIRSTNAME, LASTNAME, CITY, STREET, BUILDINGNUMBER, ZIPCODE, PHONE, EMAIL,
  IBAN, BANKACCOUNT (RIB), SSN (CIN / national ID), DATEOFBIRTH, ORGANIZATION
"""

from __future__ import annotations

import json
import random
import sys
from dataclasses import dataclass, field
from pathlib import Path

FIRST_NAMES = [
    "Mohamed", "Youssef", "Ahmed", "Amine", "Hamza", "Imane", "Salma", "Fatima Zahra",
    "Nadia", "Khadija", "Othmane", "Soukaina", "Yassine", "Meryem", "Hajar", "Ayoub",
    "Ilyas", "Oumaima", "Kenza", "Reda", "Abderrahim", "Latifa", "Hicham", "Samira",
    "Zakaria", "Ghita", "Mehdi", "Asmae", "Adil", "Rachid", "Lamia", "Brahim",
    "Driss", "Naima", "Anas", "Ibtissam", "Soufiane", "Sanaa", "Badr", "Houda",
    "Abdellah", "Abdelkader", "Abdelaziz", "Abdelilah", "Abdellatif", "Abdelmajid",
    "Aicha", "Amal", "Amina", "Anass", "Aziza", "Bouchra", "Chaimae", "Chaymae",
    "Dounia", "Fadwa", "Farid", "Fatiha", "Fouad", "Habiba", "Halima", "Hanane",
    "Hassan", "Hayat", "Houria", "Jamal", "Jawad", "Kamal", "Karim", "Khalid",
    "Khalil", "Laila", "Loubna", "Malika", "Meriem", "Mounir", "Mustapha", "Nabil",
    "Najat", "Nawal", "Nezha", "Noureddine", "Omar", "Rachida", "Rim", "Saad",
    "Saida", "Siham", "Tarik", "Wafae", "Widad", "Younes", "Zineb", "Zohra",
    "Oussama", "Hind", "Kawtar", "Mouna", "Aya", "Ines", "Sara", "Yasmine",
    "Redouane", "Nizar", "Bilal", "Taha", "Ismail", "Mouad", "Ayman", "Hafsa",
]
LAST_NAMES = [
    "El Idrissi", "Benali", "Alaoui", "Bennani", "Tazi", "Chraibi", "Berrada", "Fassi",
    "Lahlou", "Benjelloun", "Ouazzani", "Sebti", "Mansouri", "Haddad", "Zouiten",
    "Kettani", "Bouzid", "Amrani", "Naciri", "Skalli", "El Khatib", "Bennis", "Rhazi",
    "Cherkaoui", "Lazrak", "Ait Ali", "Ben Jelloun", "Tahiri", "Ghazali", "Mekouar",
    "El Amrani", "El Fassi", "El Mansouri", "El Ouazzani", "El Yousfi", "El Moussaoui",
    "Bennani", "Bensouda", "Bensalem", "Benkirane", "Benabdallah", "Benhaddou",
    "Ait Benhaddou", "Ait El Haj", "Ait Lahcen", "Ait Moussa", "Ait Ouahman",
    "Bouazza", "Boukhari", "Boussaid", "Chakir", "Chraibi", "El Azhar", "El Khalfi",
    "El Malki", "El Ouardi", "Ferhane", "Filali", "Guessous", "Hajji", "Lamrani",
    "Lazraq", "Mernissi", "Ouarzazi", "Rhiouani", "Sefrioui", "Sqalli", "Tounsi",
    "Zniber", "El Andaloussi", "El Harrak", "El Mokhtari", "El Omari", "El Yazidi",
]
ARABIC_FIRST = ["محمد", "يوسف", "أحمد", "أمين", "حمزة", "إيمان", "سلمى", "فاطمة الزهراء", "نادية", "خديجة", "مريم", "ياسين"]
ARABIC_LAST = ["الإدريسي", "بنعلي", "العلوي", "بناني", "التازي", "الشرايبي", "برادة", "الفاسي"]

CITIES = [
    "Casablanca", "Rabat", "Marrakech", "Fès", "Tanger", "Agadir", "Meknès", "Oujda",
    "Kénitra", "Tétouan", "Salé", "Témara", "Mohammedia", "El Jadida", "Nador", "Béni Mellal",
    "Berkane", "Safi", "Ouezzane", "Ouarzazate", "Errachidia", "Khouribga", "Settat",
    "Larache", "Essaouira", "Khemisset", "Berrechid", "Taourirt", "Guercif", "Sefrou",
    "Ifrane", "Azrou", "Midelt", "Taza", "Al Hoceima", "Chefchaouen", "Martil", "Fnideq",
    "Dakhla", "Laâyoune", "Guelmim", "Tan-Tan", "Tiznit", "Taroudant", "Oulad Teima",
    "Ait Melloul", "Inzegane", "Ben Guerir", "Youssoufia", "Sidi Kacem", "Sidi Slimane",
]
ARABIC_CITIES = ["الدار البيضاء", "الرباط", "مراكش", "فاس", "طنجة", "أكادير", "مكناس"]
STREETS = [
    "Boulevard Mohammed V", "Avenue Hassan II", "Rue Abderrahmane Sadiki", "Boulevard Zerktouni",
    "Avenue des FAR", "Rue Allal Ben Abdellah", "Boulevard d'Anfa", "Avenue Med V",
    "Rue Oqba Ibnou Nafii", "Boulevard Al Massira", "Rue de la Liberté", "Avenue Yacoub El Mansour",
    "Rue Ibn Battouta", "Boulevard Ghandi", "Lotissement Al Fath", "Hay Riad",
    "Rue Ibn Sina", "Rue des Oranges", "Avenue Mohammed VI", "Rue Al Qods", "Rue Al Atlas",
    "Boulevard Moulay Ismail", "Avenue Al Massira Al Khadra", "Rue des Almohades", "Rue des Saadiens",
    "Lotissement Al Amal", "Hay Al Qods", "Hay Salam", "Hay Mohammadi", "Rue de la Mosquée",
    "Avenue des Nations Unies", "Rue Ibn Khaldoun", "Rue Al Mouahidine", "Boulevard Al Wahda",
    "Rue des Oliviers", "Rue des Palmiers", "Avenue Al Andalous", "Rue Al Fath", "Rue Al Amal",
    "Impasse des Roses", "Rue du 20 Août", "Rue du 11 Janvier", "Avenue Moulay Youssef",
]
EMAIL_DOMAINS = ["gmail.com", "hotmail.com", "yahoo.fr", "outlook.com", "menara.ma", "iam.ma", "orange.ma"]
ORGS = [
    "Attijariwafa Bank", "Maroc Telecom", "OCP Group", "Royal Air Maroc", "BMCE Bank",
    "Label'Vie", "Marjane", "ONEE", "Inwi", "Bank Al-Maghrib", "Banque Populaire",
    "CIH Bank", "Crédit du Maroc", "Wafa Assurance", "RMA", "Lydec", "Redal", "Amendis",
    "Office Chérifien des Phosphates", "ONCF", "ADM", "RAM Handling", "Mars Maroc",
    "Cosumar", "Lesieur Cristal", "Centrale Danone", "Renault Maroc", "STMicroelectronics",
    "Managem", "Holmarcom", "Saham", "Addoha", "Alliances", "Yasmine Immobilier",
    "Université Mohammed V", "Université Hassan II", "CHU Ibn Sina", "CHU Ibn Rochd",
]
BANK_CODES = ["007", "011", "022", "130", "145", "170", "190", "230"]


def _pick(rng: random.Random, items: list[str]) -> str:
    return items[rng.randrange(len(items))]


def _digits(rng: random.Random, n: int) -> str:
    return "".join(str(rng.randrange(10)) for _ in range(n))


def gen_phone(rng: random.Random) -> str:
    style = rng.random()
    if rng.random() < 0.3:
        body = f"{rng.choice(['6', '7'])}{_digits(rng, 8)}"
        sep = rng.choice([" ", ".", "-", ""])
        grp = [body[:1], body[1:3], body[3:5], body[5:7], body[7:9]]
        formatted = sep.join(grp)
        return f"+212 {formatted}" if style < 0.5 else f"+212{body}"
    body = f"0{rng.choice(['5', '6', '7'])}{_digits(rng, 8)}"
    if style < 0.4:
        return body
    sep = rng.choice([" ", ".", "-"])
    return sep.join([body[:2], body[2:4], body[4:6], body[6:8], body[8:10]])


def gen_cin(rng: random.Random) -> str:
    letters = "".join(rng.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ") for _ in range(rng.choice([1, 2])))
    return letters + _digits(rng, rng.choice([5, 6, 6]))


def gen_rib(rng: random.Random) -> str:
    bank = _pick(rng, BANK_CODES)
    city = _digits(rng, 3)
    account = _digits(rng, 16)
    key = _digits(rng, 2)
    if rng.random() < 0.5:
        return f"{bank} {city} {account} {key}"
    return f"{bank}{city}{account}{key}"


def gen_iban(rng: random.Random) -> str:
    raw = f"MA{_digits(rng, 2)}{_digits(rng, 3)}{_digits(rng, 3)}{_digits(rng, 16)}{_digits(rng, 2)}"
    return " ".join(raw[i : i + 4] for i in range(0, len(raw), 4))


def gen_zip(rng: random.Random) -> str:
    return _digits(rng, 5)


def gen_building(rng: random.Random) -> str:
    return str(rng.randrange(1, 300))


def gen_dob(rng: random.Random) -> str:
    day = rng.randrange(1, 29)
    month = rng.randrange(1, 13)
    year = rng.randrange(1955, 2006)
    return f"{day:02d}/{month:02d}/{year}" if rng.random() < 0.7 else f"{day:02d}-{month:02d}-{year}"


@dataclass
class Builder:
    """Accumulates text and records the span of each PII piece."""

    text: str = ""
    spans: list[dict[str, object]] = field(default_factory=list)

    def add(self, piece: str, label: str | None = None) -> None:
        if label is not None:
            start = len(self.text)
            self.spans.append({"start": start, "end": start + len(piece), "label": label})
        self.text += piece

    def lit(self, piece: str) -> None:
        self.text += piece


def person(rng: random.Random, b: Builder, arabic: bool = False) -> tuple[str, str]:
    first = _pick(rng, ARABIC_FIRST if arabic else FIRST_NAMES)
    last = _pick(rng, ARABIC_LAST if arabic else LAST_NAMES)
    b.add(first, "FIRSTNAME")
    b.lit(" ")
    b.add(last, "LASTNAME")
    return first, last


def address(rng: random.Random, b: Builder) -> None:
    b.add(gen_building(rng), "BUILDINGNUMBER")
    b.lit(", ")
    b.add(_pick(rng, STREETS), "STREET")
    b.lit(", ")
    b.add(gen_zip(rng), "ZIPCODE")
    b.lit(" ")
    b.add(_pick(rng, CITIES), "CITY")


def email_for(rng: random.Random, first: str, last: str) -> str:
    user = f"{first.lower().split()[0]}.{last.lower().replace(' ', '')}{rng.randrange(1, 99)}"
    return f"{user}@{_pick(rng, EMAIL_DOMAINS)}"


# Each template appends to the builder. Mixed French, Darija-in-Latin and Arabic script.
def t_cv_header(rng: random.Random, b: Builder) -> None:
    b.lit("CURRICULUM VITAE\n")
    first, last = person(rng, b)
    b.lit("\nAdresse : ")
    address(rng, b)
    b.lit("\nTél : ")
    b.add(gen_phone(rng), "PHONE")
    b.lit(" | Email : ")
    b.add(email_for(rng, first, last), "EMAIL")
    b.lit("\nNé(e) le : ")
    b.add(gen_dob(rng), "DATEOFBIRTH")
    b.lit("\n")


def t_letter(rng: random.Random, b: Builder) -> None:
    b.lit("Objet : demande de rendez-vous\n\nBonjour, je m'appelle ")
    first, last = person(rng, b)
    b.lit(" et je vous contacte au ")
    b.add(gen_phone(rng), "PHONE")
    b.lit(f". Je réside à {_pick(rng, CITIES)} au ")
    b.add(_pick(rng, STREETS), "STREET")
    b.lit(" n° ")
    b.add(gen_building(rng), "BUILDINGNUMBER")
    b.lit(". Merci de me répondre sur ")
    b.add(email_for(rng, first, last), "EMAIL")
    b.lit(".\n")


def t_id_card(rng: random.Random, b: Builder) -> None:
    b.lit("Carte nationale : ")
    b.add(gen_cin(rng), "SSN")
    b.lit(" délivrée à ")
    b.add(_pick(rng, CITIES), "CITY")
    b.lit(". Titulaire : ")
    person(rng, b)
    b.lit(".\n")


def t_bank(rng: random.Random, b: Builder) -> None:
    b.lit("Pour le virement, merci d'utiliser le RIB ")
    b.add(gen_rib(rng), "BANKACCOUNT")
    b.lit(" au nom de ")
    person(rng, b)
    b.lit(".\n")


def t_iban(rng: random.Random, b: Builder) -> None:
    b.lit("IBAN : ")
    b.add(gen_iban(rng), "IBAN")
    b.lit(" (bénéficiaire ")
    b.add(_pick(rng, ORGS), "ORGANIZATION")
    b.lit(").\n")


def t_chat(rng: random.Random, b: Builder) -> None:
    b.lit("salam, ana smiti ")
    b.add(_pick(rng, FIRST_NAMES).split()[0], "FIRSTNAME")
    b.lit(" mn ")
    b.add(_pick(rng, CITIES), "CITY")
    b.lit(", waxa tqder t3eyeT 3lia 3la ")
    b.add(gen_phone(rng), "PHONE")
    b.lit("?\n")


def t_arabic(rng: random.Random, b: Builder) -> None:
    b.lit("السيد ")
    person(rng, b, arabic=True)
    b.lit(" يقيم في ")
    b.add(_pick(rng, ARABIC_CITIES), "CITY")
    b.lit(". للتواصل: ")
    b.add(gen_phone(rng), "PHONE")
    b.lit("\n")


def t_employee(rng: random.Random, b: Builder) -> None:
    b.lit("Fiche employé — ")
    person(rng, b)
    b.lit(", né(e) le ")
    b.add(gen_dob(rng), "DATEOFBIRTH")
    b.lit(", travaille chez ")
    b.add(_pick(rng, ORGS), "ORGANIZATION")
    b.lit(". CIN ")
    b.add(gen_cin(rng), "SSN")
    b.lit(".\n")


def t_invoice(rng: random.Random, b: Builder) -> None:
    b.lit("Facture n° ")
    b.lit(_digits(rng, 6))
    b.lit(" établie pour ")
    first, last = person(rng, b)
    b.lit(", ")
    address(rng, b)
    b.lit(". Contact : ")
    b.add(email_for(rng, first, last), "EMAIL")
    b.lit(".\n")


def t_form(rng: random.Random, b: Builder) -> None:
    b.lit("Nom : ")
    person(rng, b)
    b.lit("\nCIN : ")
    b.add(gen_cin(rng), "SSN")
    b.lit("\nDate de naissance : ")
    b.add(gen_dob(rng), "DATEOFBIRTH")
    b.lit("\nVille : ")
    b.add(_pick(rng, CITIES), "CITY")
    b.lit("\nTéléphone : ")
    b.add(gen_phone(rng), "PHONE")
    b.lit("\n")


def t_transfer(rng: random.Random, b: Builder) -> None:
    b.lit("Virement de ")
    b.lit(f"{rng.randrange(100, 50000)} MAD")
    b.lit(" au profit de ")
    person(rng, b)
    b.lit(", RIB ")
    b.add(gen_rib(rng), "BANKACCOUNT")
    b.lit(", IBAN ")
    b.add(gen_iban(rng), "IBAN")
    b.lit(".\n")


def t_short(rng: random.Random, b: Builder) -> None:
    kind = rng.randrange(4)
    if kind == 0:
        person(rng, b)
        b.lit(" — ")
        b.add(gen_phone(rng), "PHONE")
    elif kind == 1:
        b.add(_pick(rng, CITIES), "CITY")
        b.lit(", ")
        b.add(gen_zip(rng), "ZIPCODE")
    elif kind == 2:
        b.add(gen_cin(rng), "SSN")
    else:
        b.add(_pick(rng, ORGS), "ORGANIZATION")
    b.lit("\n")


def t_darija2(rng: random.Random, b: Builder) -> None:
    b.lit("slm, ana ")
    b.add(_pick(rng, FIRST_NAMES).split()[0], "FIRSTNAME")
    b.lit(" w saken f ")
    b.add(_pick(rng, CITIES), "CITY")
    b.lit(". l'adresse dyali: ")
    b.add(gen_building(rng), "BUILDINGNUMBER")
    b.lit(" ")
    b.add(_pick(rng, STREETS), "STREET")
    b.lit(". cin: ")
    b.add(gen_cin(rng), "SSN")
    b.lit("\n")


def t_neutral(rng: random.Random, b: Builder) -> None:
    b.lit(
        rng.choice(
            [
                "Le rapport trimestriel est attendu avant la fin du mois.",
                "Merci pour votre message, je reviens vers vous demain.",
                "La réunion est prévue à 10h dans la salle 3.",
                "Le total de la facture s'élève à 1 250,00 MAD hors taxes.",
                "Nous avons besoin de deux nouveaux postes pour le service qualité.",
                "Les ventes ont augmenté de 12% par rapport à l'année dernière.",
                "Rendez-vous lundi à Casablanca pour la signature du contrat.",
            ]
        )
        + "\n"
    )


TEMPLATES = [
    (t_cv_header, 2), (t_letter, 2), (t_id_card, 2), (t_bank, 2), (t_iban, 1),
    (t_chat, 2), (t_arabic, 2), (t_employee, 2), (t_neutral, 1),
    (t_invoice, 2), (t_form, 2), (t_transfer, 2), (t_short, 2), (t_darija2, 2),
]


def make_example(rng: random.Random, min_parts: int = 1, max_parts: int = 4) -> dict[str, object]:
    b = Builder()
    fns = [fn for fn, weight in TEMPLATES for _ in range(weight)]
    for _ in range(rng.randint(min_parts, max_parts)):
        rng.choice(fns)(rng, b)
    return {"text": b.text, "spans": b.spans}


def generate(n: int, seed: int) -> list[dict[str, object]]:
    rng = random.Random(seed)
    seen: set[str] = set()
    out: list[dict[str, object]] = []
    while len(out) < n:
        ex = make_example(rng)
        if ex["text"] in seen:
            continue
        seen.add(str(ex["text"]))
        out.append(ex)
    return out


def check(example: dict[str, object]) -> None:
    text = str(example["text"])
    for span in example["spans"]:  # type: ignore[union-attr]
        piece = text[span["start"] : span["end"]]  # type: ignore[index]
        assert piece.strip() == piece and piece, (piece, span)


if __name__ == "__main__":
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("training/data")
    out_dir.mkdir(parents=True, exist_ok=True)
    total = int(sys.argv[2]) if len(sys.argv) > 2 else 4000
    data = generate(total, seed=20260517)
    for ex in data:
        check(ex)
    n_test = max(400, total // 10)
    n_val = max(200, total // 20)
    splits = {
        "test": data[:n_test],
        "val": data[n_test : n_test + n_val],
        "train": data[n_test + n_val :],
    }
    for name, rows in splits.items():
        with (out_dir / f"{name}.jsonl").open("w", encoding="utf-8") as f:
            for row in rows:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
    counts: dict[str, int] = {}
    for ex in data:
        for span in ex["spans"]:  # type: ignore[union-attr]
            counts[str(span["label"])] = counts.get(str(span["label"]), 0) + 1  # type: ignore[index]
    print(json.dumps({k: len(v) for k, v in splits.items()}), json.dumps(counts, ensure_ascii=False))
