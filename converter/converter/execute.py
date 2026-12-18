"""Auftragsablauf im isolierten Prozess; importiert native Parser.

Nur nach ``sandbox.isolate`` importieren (siehe ``cli``). Verhalten wie
``backend/app/worker/child.py``: Bild = ein Ergebnis; PDF = Analyse, danach
jede Stufe aus dem Original, Teilfehler betreffen nur die jeweilige Stufe.
Audio und Video = ein Ergebnis wie bei Bildern. Excel zu CSV = ein Ergebnis (CSV oder ZIP).
Word zu PDF = ein Ergebnis.
"""

from __future__ import annotations

import time
from pathlib import Path

from converter.errors import ProcessingError
from converter.options import (
    AudioOptions,
    DocxPdfOptions,
    ExcelCsvOptions,
    ImageOptions,
    ImagePdfOptions,
    MarkdownOptions,
    PdfImageOptions,
    PdfMergeOptions,
    PdfOptions,
    SplitOptions,
    VideoOptions,
)
from converter.processing.audio import pipeline as audio
from converter.processing.docx import pipeline as docx
from converter.processing.files import discard
from converter.processing.imagepdf import pipeline as imagepdf
from converter.processing.images.pipeline import convert
from converter.processing.markdown import pipeline as markdown
from converter.processing.pdf.pipeline import analyze, compress
from converter.processing.pdf.rotate import rotate
from converter.processing.pdf_merge import pipeline as pdf_merge
from converter.processing.pdfimage import pipeline as pdfimage
from converter.processing.split import pipeline as split
from converter.processing.spreadsheet import pipeline as spreadsheet
from converter.processing.video import pipeline as video
from converter.protocol import EventWriter, Request, ResultTarget
from converter.rotate_options import PdfRotateOptions

# Fortschritt höchstens alle 0,25 s je Stufe (plus erstes und letztes Ereignis),
# damit PDFs mit Tausenden Bildern die Ereignisgrenzen von Go nicht fluten.
PROGRESS_INTERVAL = 0.25


def _failure(writer: EventWriter, target: ResultTarget, exc: Exception, fallback: str) -> None:
    discard(Path(target.path))
    if isinstance(exc, ProcessingError):
        writer.error(target.id, exc.code, fallback)
    elif isinstance(exc, MemoryError):
        writer.error(target.id, "memory-limit", fallback)
    else:
        writer.error(target.id, fallback, fallback)


def run_image(request: Request, options: ImageOptions, writer: EventWriter) -> None:
    (target,) = request.results
    writer.progress_encode()
    try:
        details = convert(Path(request.source), Path(target.path), options, request.limits)
    except Exception as exc:
        _failure(writer, target, exc, "encode-failed")
        return
    writer.result(target.id, details)


def run_image_pdf(request: Request, options: ImagePdfOptions, writer: EventWriter) -> None:
    (target,) = request.results
    writer.progress_encode()
    try:
        details = imagepdf.convert(Path(request.source), Path(target.path), options, request.limits)
    except Exception as exc:
        _failure(writer, target, exc, "encode-failed")
        return
    writer.result(target.id, details)


def run_audio(request: Request, options: AudioOptions, writer: EventWriter) -> None:
    (target,) = request.results
    writer.progress_encode()
    last = 0.0

    def progress(current: int, total: int) -> None:
        nonlocal last
        now = time.monotonic()
        if current >= total or now - last >= PROGRESS_INTERVAL:
            last = now
            writer.progress_encode_frames(current, total)

    try:
        details = audio.convert(
            Path(request.source), Path(target.path), options, request.limits, progress
        )
    except Exception as exc:
        _failure(writer, target, exc, "encode-failed")
        return
    writer.result(target.id, details)


def run_video(request: Request, options: VideoOptions, writer: EventWriter) -> None:
    (target,) = request.results
    writer.progress_encode()
    last = 0.0

    def progress(current: int, total: int) -> None:
        nonlocal last
        now = time.monotonic()
        if current >= total or now - last >= PROGRESS_INTERVAL:
            last = now
            writer.progress_encode_frames(current, total)

    try:
        details = video.convert(
            Path(request.source), Path(target.path), options, request.limits, progress
        )
    except Exception as exc:
        _failure(writer, target, exc, "encode-failed")
        return
    writer.result(target.id, details)


def run_pdf_image(request: Request, options: PdfImageOptions, writer: EventWriter) -> None:
    (target,) = request.results
    writer.progress_encode()
    last = 0.0

    def progress(current: int, total: int) -> None:
        nonlocal last
        now = time.monotonic()
        if current in {0, total} or now - last >= PROGRESS_INTERVAL:
            last = now
            writer.progress_encode_frames(current, total)

    try:
        details = pdfimage.convert(
            Path(request.source), Path(target.path), options, request.limits, progress
        )
    except Exception as exc:
        _failure(writer, target, exc, "encode-failed")
        return
    writer.result(target.id, details)


def run_excel_csv(request: Request, options: ExcelCsvOptions, writer: EventWriter) -> None:
    """Ein Ergebnis (CSV oder ZIP); Fortschritt in Arbeitsblättern."""
    (target,) = request.results
    writer.progress_encode()
    last = 0.0

    def progress(current: int, total: int) -> None:
        nonlocal last
        now = time.monotonic()
        if current in {0, total} or now - last >= PROGRESS_INTERVAL:
            last = now
            writer.progress_encode_frames(current, total)

    try:
        details = spreadsheet.convert(
            Path(request.source), Path(target.path), options, request.limits, progress
        )
    except Exception as exc:
        _failure(writer, target, exc, "parse-failed")
        return
    writer.result(target.id, details)


def run_docx_pdf(request: Request, writer: EventWriter) -> None:
    """Ein Ergebnis; LibreOffice meldet keinen Fortschritt."""
    (target,) = request.results
    writer.progress_encode()
    try:
        details = docx.convert(Path(request.source), Path(target.path), request.limits)
    except Exception as exc:
        _failure(writer, target, exc, "encode-failed")
        return
    writer.result(target.id, details)


def run_pdf(request: Request, options: PdfOptions, writer: EventWriter) -> None:
    source = Path(request.source)
    limits = request.limits
    # Analysefehler (verschlüsselt, beschädigt, Grenze) beenden den Auftrag: fatal.
    writer.analysis(analyze(source, limits))
    used = 0
    for target in request.results:
        level = target.level or ""
        last = 0.0

        def progress(current: int, total: int, level: str = level) -> None:
            nonlocal last
            now = time.monotonic()
            if current in {0, total} or now - last >= PROGRESS_INTERVAL:
                last = now
                writer.progress_variant(level, current, total)

        path = Path(target.path)
        try:
            remaining = limits.pdf_max_results_total_bytes - used
            if remaining <= 0:
                raise ProcessingError("result-too-large")
            details = compress(source, path, level, limits, progress, output_limit=remaining)
            size = path.stat().st_size
            if size > remaining:
                raise ProcessingError("result-too-large")
        except Exception as exc:
            _failure(writer, target, exc, "parse-failed")
            continue
        used += size
        writer.result(target.id, details)


def run_pdf_rotate(request: Request, options: PdfRotateOptions, writer: EventWriter) -> None:
    """Ein Ergebnis wie bei Bildern; Ausgabegrenze ist das PDF-Gesamtbudget."""
    (target,) = request.results
    writer.progress_encode()
    try:
        details = rotate(Path(request.source), Path(target.path), options, request.limits)
    except Exception as exc:
        _failure(writer, target, exc, "parse-failed")
        return
    writer.result(target.id, details)


def execute(request: Request, writer: EventWriter) -> None:
    options = request.options
    if isinstance(options, ImageOptions):
        run_image(request, options, writer)
    elif isinstance(options, AudioOptions):
        run_audio(request, options, writer)
    elif isinstance(options, MarkdownOptions):
        (target,) = request.results
        writer.progress_encode()
        try:
            details = markdown.convert(
                Path(request.source), Path(target.path), request.limits, options
            )
        except Exception as exc:
            _failure(writer, target, exc, "encode-failed")
            return
        writer.result(target.id, details)
    elif isinstance(options, SplitOptions):
        (target,) = request.results
        writer.progress_encode()
        try:
            details = split.convert(
                Path(request.source), Path(target.path), options, request.limits
            )
        except Exception as exc:
            _failure(writer, target, exc, "parse-failed")
            return
        writer.result(target.id, details)
    elif isinstance(options, PdfRotateOptions):
        run_pdf_rotate(request, options, writer)
    elif isinstance(options, PdfMergeOptions):
        (target,) = request.results
        writer.progress_encode()
        try:
            details = pdf_merge.merge(Path(request.source), Path(target.path), request.limits)
        except Exception as exc:
            _failure(writer, target, exc, "encode-failed")
            return
        writer.result(target.id, details)
    elif isinstance(options, ImagePdfOptions):
        run_image_pdf(request, options, writer)
    elif isinstance(options, PdfImageOptions):
        run_pdf_image(request, options, writer)
    elif isinstance(options, VideoOptions):
        run_video(request, options, writer)
    elif isinstance(options, ExcelCsvOptions):
        run_excel_csv(request, options, writer)
    elif isinstance(options, DocxPdfOptions):
        run_docx_pdf(request, writer)
    elif isinstance(options, PdfOptions):
        run_pdf(request, options, writer)
