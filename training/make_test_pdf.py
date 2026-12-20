"""Build the hand-written Moroccan patient PDF used for the end-to-end UI test."""

from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

TEXT = """FICHE PATIENT - CONFIDENTIEL

Nom : Yassine El Ouazzani
Date de naissance : 12/04/1987
Adresse : 24 rue Ibn Sina, appartement 5, Casablanca 20250
Telephone : +212 661 34 56 78
Email : yassine.elouazzani@gmail.com
CIN : AB123456
Compte bancaire : 007 780 000123456789012 34
IBAN : MA64 0077 8000 0123 4567 8901 234

Motif de consultation : suivi d'hypertension.
Traitement : Amlodipine 5 mg, un comprime le matin.

Medecin referent : Dr. Salma Bennani
Clinique Al Amal, 45 boulevard Zerktouni, Rabat
"""

OUT = Path.home() / "AppData/Local/Temp/opencode/fiche_patient.pdf"


def main() -> None:
    styles = getSampleStyleSheet()
    body = styles["BodyText"]
    body.leading = 18
    doc = SimpleDocTemplate(
        str(OUT), pagesize=A4, leftMargin=56, rightMargin=56, topMargin=56, bottomMargin=56
    )
    flow = [Paragraph("Cabinet medical - dossier patient", styles["Heading2"]), Spacer(1, 12)]
    for line in TEXT.split("\n"):
        flow.append(Paragraph(line.replace("&", "&amp;"), body) if line.strip() else Spacer(1, 8))
    doc.build(flow)
    print(OUT, OUT.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
