"""Face detection with OpenCV YuNet and face-only blurring.

Detection runs on the ORIGINAL image, so face boxes need no coordinate
transform and can be combined with OCR boxes safely. Only face regions are
modified: text is never touched.

The YuNet ONNX model is not bundled with the repository. Set
``ANONYMIZER_YUNET_MODEL`` to its path, or run ``scripts/download_yunet.py``.
When the model is missing the detector raises :class:`FaceModelUnavailable`
instead of failing silently.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Protocol

import cv2
import numpy as np

from anonymizer.imaging.imageops import to_bgr
from anonymizer.imaging.types import BBox, FaceBox

YUNET_ENV = "ANONYMIZER_YUNET_MODEL"
DEFAULT_MODEL_NAME = "face_detection_yunet_2023mar.onnx"
PROJECT_ROOT = Path(__file__).resolve().parents[3]

BlurStyle = str  # "gaussian" | "pixelate" | "solid"


class FaceModelUnavailable(RuntimeError):
    """Raised when the YuNet model file cannot be found."""


class FaceDetectionError(RuntimeError):
    """Raised when YuNet fails on an image; the message never contains text."""


class FaceDetector(Protocol):
    """Minimal detector surface used by the pipeline."""

    def detect(self, image: np.ndarray) -> list[FaceBox]:
        ...


def resolve_model_path(model_path: str | Path | None = None) -> Path:
    """Locate the YuNet model, honouring the explicit path then the env var."""
    if model_path is not None:
        candidate = Path(model_path)
    elif os.getenv(YUNET_ENV):
        candidate = Path(os.environ[YUNET_ENV])
    else:
        candidate = PROJECT_ROOT / "models" / DEFAULT_MODEL_NAME

    if not candidate.exists():
        raise FaceModelUnavailable(
            f"YuNet model not found at {candidate}. "
            f"Set {YUNET_ENV} or run scripts/download_yunet.py."
        )
    return candidate


class YuNetFaceDetector:
    """Detect faces with OpenCV's YuNet model.

    Detection runs on the original image. When nothing is found the detector
    retries once on an upscaled copy (bounded, with a slightly lower score
    threshold) so small portrait photos on scanned pages are not missed. Every
    returned box is expanded by ``margin`` (fraction of the face size) so the
    blur covers hair, chin and ears, not just the inner face.
    """

    def __init__(
        self,
        model_path: str | Path | None = None,
        *,
        score_threshold: float = 0.6,
        nms_threshold: float = 0.3,
        top_k: int = 5000,
        margin: float = 0.15,
        retry_upscale: float = 2.0,
        max_retry_edge: int = 2400,
        tile_size: int = 1280,
        tile_overlap: float = 0.25,
    ) -> None:
        if not 0.0 <= margin <= 1.0:
            raise ValueError("margin must be between 0 and 1")
        if retry_upscale < 1.0:
            raise ValueError("retry_upscale must be at least 1")
        if not 0.0 <= tile_overlap < 1.0:
            raise ValueError("tile_overlap must be in [0, 1)")
        self.model_path = resolve_model_path(model_path)
        self.score_threshold = score_threshold
        self.nms_threshold = nms_threshold
        self.top_k = top_k
        self.margin = margin
        self.retry_upscale = retry_upscale
        self.max_retry_edge = max_retry_edge
        self.tile_size = max(64, tile_size)
        self.tile_overlap = tile_overlap

    def _detect_scaled(
        self,
        bgr: np.ndarray,
        scale: float,
        score_threshold: float,
    ) -> list[FaceBox]:
        height, width = bgr.shape[:2]
        if abs(scale - 1.0) < 1e-6:
            work = bgr
        else:
            new_width = max(1, int(round(width * scale)))
            new_height = max(1, int(round(height * scale)))
            work = cv2.resize(bgr, (new_width, new_height), interpolation=cv2.INTER_CUBIC)

        work_height, work_width = work.shape[:2]
        try:
            detector = cv2.FaceDetectorYN.create(
                str(self.model_path),
                "",
                (work_width, work_height),
                score_threshold,
                self.nms_threshold,
                self.top_k,
            )
            _, raw_faces = detector.detect(work)
        except cv2.error as exc:  # pragma: no cover - depends on the model file
            raise FaceDetectionError("YuNet failed to process the image") from exc

        if raw_faces is None:
            return []

        scale_x = width / work_width
        scale_y = height / work_height
        faces: list[FaceBox] = []
        for row in raw_faces:
            x, y, face_width, face_height = (float(value) for value in row[:4])
            confidence = float(row[-1])
            bbox = BBox.from_floats(
                x * scale_x,
                y * scale_y,
                (x + face_width) * scale_x,
                (y + face_height) * scale_y,
            ).clamp(width, height)
            if bbox.area == 0:
                continue
            faces.append(FaceBox(bbox=bbox, confidence=confidence))
        return faces

    def _detect_tiled(self, bgr: np.ndarray) -> list[FaceBox]:
        """Scan overlapping tiles to catch small faces on large pages."""
        height, width = bgr.shape[:2]
        step = max(1, int(round(self.tile_size * (1.0 - self.tile_overlap))))
        found: list[FaceBox] = []
        for y in range(0, height, step):
            for x in range(0, width, step):
                tile = bgr[y : min(y + self.tile_size, height), x : min(x + self.tile_size, width)]
                if tile.shape[0] < 32 or tile.shape[1] < 32:
                    continue
                for face in self._detect_scaled(tile, 1.0, self.score_threshold):
                    bbox = BBox(
                        face.bbox.x1 + x,
                        face.bbox.y1 + y,
                        face.bbox.x2 + x,
                        face.bbox.y2 + y,
                    ).clamp(width, height)
                    if bbox.area:
                        found.append(FaceBox(bbox=bbox, confidence=face.confidence))
        return _merge_faces(found)

    def detect(self, image: np.ndarray) -> list[FaceBox]:
        bgr = to_bgr(image)
        height, width = bgr.shape[:2]
        if width <= 0 or height <= 0:
            return []

        faces = self._detect_scaled(bgr, 1.0, self.score_threshold)
        if max(width, height) > self.tile_size:
            # Tiles also run when a face was already found so a small secondary
            # photo on the same page is not missed.
            faces.extend(self._detect_tiled(bgr))
        if not faces:
            scale = min(self.retry_upscale, self.max_retry_edge / max(width, height))
            if scale >= 1.15:
                faces = self._detect_scaled(
                    bgr, scale, max(0.3, min(self.score_threshold, 0.5))
                )

        faces = _merge_faces(faces)
        return [_expand_face(face, width, height, self.margin) for face in faces]


def _merge_faces(faces: list[FaceBox], iou_threshold: float = 0.5) -> list[FaceBox]:
    """Keep the best-scoring box when detections overlap."""
    ranked = sorted(faces, key=lambda face: face.confidence, reverse=True)
    kept: list[FaceBox] = []
    for face in ranked:
        if any(face.bbox.iou(other.bbox) >= iou_threshold for other in kept):
            continue
        kept.append(face)
    return kept


def _expand_face(face: FaceBox, width: int, height: int, margin: float) -> FaceBox:
    """Grow a face box by ``margin`` of its size, clamped to the image."""
    bbox = face.bbox
    pad_x = int(round(bbox.width * margin))
    pad_y = int(round(bbox.height * margin))
    expanded = BBox(
        max(0, bbox.x1 - pad_x),
        max(0, bbox.y1 - pad_y),
        min(width, bbox.x2 + pad_x),
        min(height, bbox.y2 + pad_y),
    )
    return FaceBox(bbox=expanded, confidence=face.confidence)


def blur_faces(
    image: np.ndarray,
    faces: list[FaceBox],
    *,
    style: BlurStyle = "gaussian",
    strength: int = 21,
) -> np.ndarray:
    """Return a copy of ``image`` with every face region hidden."""
    bgr = to_bgr(image).copy()
    height, width = bgr.shape[:2]

    for face in faces:
        bbox = face.bbox.clamp(width, height)
        if bbox.width < 1 or bbox.height < 1:
            continue
        region = bgr[bbox.y1 : bbox.y2, bbox.x1 : bbox.x2]

        if style == "solid":
            region[:] = (15, 23, 42)
        elif style == "pixelate":
            block = max(3, int(strength))
            small_width = max(1, bbox.width // block)
            small_height = max(1, bbox.height // block)
            small = cv2.resize(region, (small_width, small_height), interpolation=cv2.INTER_LINEAR)
            region[:] = cv2.resize(
                small, (bbox.width, bbox.height), interpolation=cv2.INTER_NEAREST
            )
        else:
            # Gaussian sigma scales with the face so a large portrait is really
            # unrecognisable, not just softened, while staying fast (capped).
            sigma = min(
                48.0,
                max(float(strength) / 3.0, min(bbox.width, bbox.height) * 0.08),
            )
            region[:] = cv2.GaussianBlur(region, (0, 0), sigmaX=sigma, sigmaY=sigma)

    return bgr
