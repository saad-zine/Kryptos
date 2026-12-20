"""Image analysis pipeline: preprocessing, OCR, faces and PDF output.

The package is additive: it does not modify the text detection engine or the
future NER model. Everything is expressed in the ORIGINAL image reference
frame so OCR boxes and face boxes can be combined safely.
"""

from anonymizer.imaging.coordinates import Transform
from anonymizer.imaging.documents import DocumentReadError, load_page_images
from anonymizer.imaging.faces import (
    FaceDetectionError,
    FaceModelUnavailable,
    YuNetFaceDetector,
    blur_faces,
)
from anonymizer.imaging.language import detect_language, is_rtl, script_ratio
from anonymizer.imaging.mapping import build_reading_text, resolve_entities, resolve_entity
from anonymizer.imaging.ner_adapter import (
    ExistingEngineNerAdapter,
    NerEntity,
    NerRequest,
    NerService,
    NullNerAdapter,
)
from anonymizer.imaging.ocr_engine import CompositeOcrEngine, EasyOcrEngine, OcrError
from anonymizer.imaging.output import PageOutput, PdfRenderError, render_pdf
from anonymizer.imaging.pipeline import analyze_document, analyze_page
from anonymizer.imaging.preprocess import Preprocessed, estimate_skew, preprocess
from anonymizer.imaging.rapidocr_engine import (
    RapidOcrEngine,
    build_ocr_engine,
    rapidocr_available,
)
from anonymizer.imaging.types import (
    BBox,
    DocumentAnalysis,
    FaceBox,
    FaceResult,
    OcrBlock,
    OcrResult,
    PageAnalysis,
    ReadingText,
    ResolvedEntity,
    TextSegment,
)
from anonymizer.imaging.validation import ValidationResult, validate_page

__all__ = [
    "BBox",
    "CompositeOcrEngine",
    "DocumentAnalysis",
    "DocumentReadError",
    "EasyOcrEngine",
    "ExistingEngineNerAdapter",
    "FaceBox",
    "FaceDetectionError",
    "FaceModelUnavailable",
    "FaceResult",
    "NerEntity",
    "NerRequest",
    "NerService",
    "NullNerAdapter",
    "OcrBlock",
    "OcrError",
    "OcrResult",
    "PageAnalysis",
    "PageOutput",
    "PdfRenderError",
    "Preprocessed",
    "RapidOcrEngine",
    "ReadingText",
    "ResolvedEntity",
    "TextSegment",
    "Transform",
    "ValidationResult",
    "YuNetFaceDetector",
    "analyze_document",
    "analyze_page",
    "blur_faces",
    "build_ocr_engine",
    "build_reading_text",
    "detect_language",
    "estimate_skew",
    "is_rtl",
    "load_page_images",
    "preprocess",
    "rapidocr_available",
    "render_pdf",
    "resolve_entities",
    "resolve_entity",
    "script_ratio",
    "validate_page",
]
