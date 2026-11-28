"""Generate the sample policy PDFs used by the verification-call demo.

Run from `backend/`:   python tools/make_sample_policies.py

Writes text-layer PDFs into app/docs/. A text layer matters: the policy brief is
built by extracting text with pypdf, and a scanned/image PDF would fall through
to the (slower, costlier, and easily broken) OCR path instead.

PDFs are emitted directly rather than via reportlab/fpdf so the demo data can be
regenerated without adding a dependency the application itself never needs. The
subset used here - Helvetica, one page per document, Tj text operators - is all
a text-only document requires.

The values deliberately match the PivcProfile a customer needs for the
Pre-Issuance Verification Call, so a document and its call agree:

    annual income  Rs. 7,00,000     premium term    5 years
    annual premium Rs. 1,00,897     maturity        15 years
    occupation     Self-Employed    returns         market-linked
"""

from __future__ import annotations

from pathlib import Path

DOCS = Path(__file__).resolve().parent.parent / "app" / "docs"


def _escape(text: str) -> str:
    """Escape the three characters that are special inside a PDF string."""
    return text.replace("\\", r"\\").replace("(", r"\(").replace(")", r"\)")


def _content_stream(lines: list[tuple[str, int, bool]]) -> bytes:
    """Build a page content stream from (text, size, bold) lines, top-down."""
    out = ["BT"]
    y = 780
    for text, size, bold in lines:
        font = "F2" if bold else "F1"
        y -= size + 8
        out.append(f"/{font} {size} Tf")
        out.append(f"1 0 0 1 56 {y} Tm")
        out.append(f"({_escape(text)}) Tj")
    out.append("ET")
    return "\n".join(out).encode("latin-1", "replace")


def write_pdf(path: Path, lines: list[tuple[str, int, bool]]) -> None:
    """Write a single-page PDF with the given lines."""
    stream = _content_stream(lines)
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
        b"/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    ]

    body = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for i, obj in enumerate(objects, start=1):
        offsets.append(len(body))
        body += f"{i} 0 obj\n".encode() + obj + b"\nendobj\n"

    xref_at = len(body)
    body += f"xref\n0 {len(objects) + 1}\n".encode()
    body += b"0000000000 65535 f \n"
    for off in offsets[1:]:
        body += f"{off:010d} 00000 n \n".encode()
    body += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
        f"startxref\n{xref_at}\n%%EOF\n"
    ).encode()

    path.write_bytes(bytes(body))


def _policy(
    *,
    plan: str,
    policy_no: str,
    holder: str,
    dob: str,
    nominee: str,
    father: str,
    occupation: str,
    start: str,
    maturity_date: str,
    sum_assured: str,
    rider: str,
    returns_note: str,
) -> list[tuple[str, int, bool]]:
    """One policy schedule, carrying every value the call reads back."""
    return [
        ("Axis Max Life Insurance", 16, True),
        ("SAMPLE DATA - Fictional document for testing purposes only", 8, False),
        ("", 4, False),
        ("LIFE INSURANCE POLICY SCHEDULE", 13, True),
        ("", 4, False),
        (f"Policy Number: {policy_no}", 11, False),
        (f"Plan Name: {plan}", 11, False),
        (f"Policy Holder: {holder}", 11, False),
        (f"Date of Birth: {dob}", 11, False),
        (f"Father's Name: {father}", 11, False),
        (f"Nominee: {nominee}", 11, False),
        (f"Occupation: {occupation}", 11, False),
        ("", 6, False),
        ("PREMIUM AND TERM", 12, True),
        ("Annual Income Declared: Rs. 7,00,000", 11, False),
        ("Annual Premium: Rs. 1,00,897", 11, False),
        ("Premium Payment Frequency: Annual", 11, False),
        ("Premium Payment Term: 5 years", 11, False),
        (f"Sum Assured: {sum_assured}", 11, False),
        ("", 6, False),
        ("DATES", 12, True),
        (f"Policy Start Date: {start}", 11, False),
        ("Maturity Term: 15 years", 11, False),
        (f"Maturity Date: {maturity_date}", 11, False),
        ("", 6, False),
        ("BENEFITS AND RIDERS", 12, True),
        (f"Additional Rider: {rider}", 11, False),
        ("Death Benefit: Sum assured plus accrued bonus", 11, False),
        ("Tax Benefit: As per prevailing tax laws", 11, False),
        ("", 6, False),
        ("IMPORTANT", 12, True),
        (returns_note, 10, False),
        ("This is a life insurance policy. It is not a Fixed Deposit,", 10, False),
        ("Recurring Deposit or Mutual Fund, and is not mandatory for", 10, False),
        ("obtaining any banking service.", 10, False),
        ("", 6, False),
        ("Free-look period: 30 days from receipt of the policy document.", 10, False),
        ("Grievance contact: care@axismaxlife.example / 1800-000-0000", 10, False),
    ]


POLICIES = {
    "Axis_Max_Life_Total_Protection_Term_Plan.pdf": _policy(
        plan="Total Protection Term Plan",
        policy_no="POL-2026-104512",
        holder="Dharmendra Kumar",
        dob="20 December 1990",
        nominee="Pooja Singh",
        father="Ramesh Kumar",
        occupation="Self-Employed",
        start="08 April 2025",
        maturity_date="08 April 2040",
        sum_assured="Rs. 1,50,00,000",
        rider="Accidental Death Benefit Rider",
        returns_note="Returns depend on market performance and are not guaranteed.",
    ),
    "Axis_Max_Life_Smart_Wealth_Plan.pdf": _policy(
        plan="Smart Wealth Plan",
        policy_no="POL-2026-104513",
        holder="Sandal Patel",
        dob="12 July 1994",
        nominee="Meera Patel",
        father="Bhavesh Patel",
        occupation="Salaried",
        start="15 May 2025",
        maturity_date="15 May 2040",
        sum_assured="Rs. 80,00,000",
        rider="Waiver of Premium Rider",
        returns_note="Returns depend on market performance and are not guaranteed.",
    ),
    "Axis_Max_Life_Guaranteed_Income_Plan.pdf": _policy(
        plan="Guaranteed Income Plan",
        policy_no="POL-2026-104514",
        holder="Anita Verma",
        dob="03 March 1988",
        nominee="Rakesh Verma",
        father="Suresh Verma",
        occupation="Self-Employed",
        start="01 June 2025",
        maturity_date="01 June 2040",
        sum_assured="Rs. 60,00,000",
        rider="Critical Illness Rider",
        returns_note="Returns depend on market performance and are not guaranteed.",
    ),
    "Axis_Max_Life_Flexi_Wealth_ULIP.pdf": _policy(
        plan="Flexi Wealth Plus ULIP",
        policy_no="POL-2026-104515",
        holder="Imran Sheikh",
        dob="27 September 1992",
        nominee="Farah Sheikh",
        father="Yusuf Sheikh",
        occupation="Salaried",
        start="20 July 2025",
        maturity_date="20 July 2040",
        sum_assured="Rs. 45,00,000",
        rider="Accidental Disability Rider",
        returns_note=(
            "This is a market-linked policy. Returns depend on market "
            "performance and are not guaranteed."
        ),
    ),
}


def main() -> None:
    DOCS.mkdir(parents=True, exist_ok=True)
    for filename, lines in POLICIES.items():
        target = DOCS / filename
        write_pdf(target, lines)
        print(f"wrote {target.name} ({target.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
