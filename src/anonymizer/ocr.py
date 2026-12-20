import logging
from pathlib import Path

from anonymizer.anonymize import anonymize_text
from anonymizer.engine import DetectionEngine

logger = logging.getLogger(__name__)
_reader = None


def _get_reader(languages=None, use_gpu=False):
    global _reader
    if languages is None:
        languages = ["fr", "en"]
    if _reader is None:
        import easyocr

        _reader = easyocr.Reader(languages, gpu=use_gpu)
    return _reader


def ocr_file(image_path, languages=None, use_gpu=False):
    """Extract text from an image or scanned page with EasyOCR."""
    image_path = Path(image_path)
    if not image_path.exists():
        raise FileNotFoundError(f"Image file not found: {image_path}")
    if languages is None:
        languages = ["fr", "en"]
    reader = _get_reader(languages=languages, use_gpu=use_gpu)
    results = reader.readtext(str(image_path), detail=1)
    texts = [res[1] for res in results]
    return " ".join(texts).strip()


def anonymize_from_image(image_path, languages=None, use_gpu=False, strategy="placeholder"):
    """OCR an image, then detect and anonymize every PII entity."""
    text = ocr_file(image_path, languages=languages, use_gpu=use_gpu)
    engine = DetectionEngine()
    entities = engine.detect_all(text)
    redacted = anonymize_text(text, entities, strategy=strategy)
    return {
        "original_text": text,
        "anonymized_text": redacted,
        "entities": [
            {
                "label": e.label,
                "start": e.start,
                "end": e.end,
                "text": e.text,
                "score": e.score,
                "source": e.source,
                "confidence": e.confidence,
            }
            for e in entities
        ],
    }


def anonymize_names_and_emails(image_path, languages=None, use_gpu=False, strategy="fake"):
    """Convenience wrapper focused on names, emails and other PII."""
    return anonymize_from_image(
        image_path, languages=languages, use_gpu=use_gpu, strategy=strategy
    )


def batch_ocr_anonymize(image_paths, languages=None, use_gpu=False, strategy="placeholder"):
    """Run the OCR + anonymization pipeline over several images."""
    return [
        anonymize_from_image(path, languages=languages, use_gpu=use_gpu, strategy=strategy)
        for path in image_paths
    ]
