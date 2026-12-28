"""Pydantic models of the source routes (area S1): adding materials, link preview, exclusions."""

from __future__ import annotations

from base64 import b64encode
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..sources.visual import PreparedVisual, VisualMediaType
from .schemas import KbMaterialSummary

KbLinkKind = Literal["video", "audio_file", "video_file", "pdf", "site"]
KbVideoPlatform = Literal["youtube", "vk", "rutube", "vimeo"]
KbHiddenKind = Literal[
    "unicode_tags",
    "bidi_control",
    "zero_width_run",
    "variation_selector_run",
    "interlinear_annotation",
    "hidden_html",
    "html_comment",
    "hidden_pdf_text",
    "unreadable_pdf_text",
]


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid")


class KbMaterialDisplay(BaseModel):
    format: Literal["image", "document", "text"]
    content: str
    page_count: int | None = None


class KbMaterialSavedFrame(BaseModel):
    frame_id: str
    timestamp_ms: int
    pinned: bool


class KbRetainedAnswerFrame(BaseModel):
    frame_id: str
    media_type: VisualMediaType
    data: str
    size: int

    @classmethod
    def from_visual(cls, frame_id: str, frame: PreparedVisual) -> KbRetainedAnswerFrame:
        return cls(frame_id=frame_id, media_type=frame.media_type,
                   data=b64encode(frame.data).decode("ascii"), size=len(frame.data))


class KbAddText(_Request):
    #: Any length; long text is split into paragraph fragments.
    text: str = Field(min_length=1)
    folder_id: str = Field(min_length=1, max_length=64)
    #: ``null`` = the first words of the text (≤ 60 characters).
    title: str | None = Field(default=None, max_length=255)
    #: Decision 15: add this material to the wiki once it is ready (``true``), keep it out
    #: (``false``), or let Settings → Wiki decide (``null``).
    to_wiki: bool | None = None


class KbAddFile(_Request):
    #: The absolute path the Electron file dialog or drop returned (PDF, DOCX, .md, .txt, images).
    path: str = Field(min_length=1, max_length=4096)
    folder_id: str = Field(min_length=1, max_length=64)
    #: ``null`` = the document's own title, else the file name.
    title: str | None = Field(default=None, max_length=255)
    #: Decision 15: add this material to the wiki once it is ready (``true``), keep it out
    #: (``false``), or let Settings → Wiki decide (``null``).
    to_wiki: bool | None = None
    selection_source: Literal["picker", "drop", "clipboard"] | None = None
    image_ocr: bool = Field(default=False, strict=True)
    expected_size: int | None = Field(default=None, ge=1)
    expected_sha256: str | None = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[0-9a-fA-F]{64}$"
    )


class KbImagePreviewRequest(_Request):
    """Trusted main-only image preview request (for an admitted disk path or stored material)."""

    path: str | None = Field(default=None, min_length=1, max_length=4096)
    material_id: str | None = Field(default=None, min_length=1, max_length=120)
    expected_size: int | None = Field(default=None, ge=1)
    expected_sha256: str | None = Field(
        default=None, min_length=64, max_length=64, pattern=r"^[0-9a-fA-F]{64}$"
    )

    @model_validator(mode="after")
    def _exactly_one(self) -> KbImagePreviewRequest:
        if (self.path is None) == (self.material_id is None):
            raise ValueError("Provide exactly one of path or material_id.")
        if self.material_id is not None and (
            self.expected_size is not None or self.expected_sha256 is not None
        ):
            raise ValueError("expected_size and expected_sha256 apply only to path previews.")
        return self


KbAddLinkMode = Literal["text", "video", "both"]


class KbAddLink(_Request):
    url: str = Field(min_length=1, max_length=4096)
    folder_id: str = Field(min_length=1, max_length=64)
    #: ``null`` = the page's (video's) title, else the domain.
    title: str | None = Field(default=None, max_length=255)
    #: A page with an embedded video (``KbLinkInfo.embedded_video``): its text, the video or both
    #: (two materials). A video link itself is always imported as a video.
    mode: KbAddLinkMode = "text"
    #: Videos only: the spoken language (``null`` = the saved languages) and provider translation.
    language: str | None = Field(default=None, max_length=32)
    translate: bool = False
    #: Decision 15: add this material to the wiki once it is ready (``true``), keep it out
    #: (``false``), or let Settings → Wiki decide (``null``).
    to_wiki: bool | None = None


class KbAddWebPage(_Request):
    """W-3 "Add to wiki" for a web page (chat web sources, "+ Material")."""

    url: str = Field(min_length=1, max_length=4096)
    #: ``null`` = the Inbox.
    folder_id: str | None = Field(default=None, min_length=1, max_length=64)
    #: Add the saved page to the wiki (the button's meaning); ``false`` only keeps the snapshot.
    to_wiki: bool = True


class KbWebPageUnavailable(BaseModel):
    """The 422 answer of ``POST /kb/materials/web`` when SKAZ can't save the page itself."""

    #: Plain English: why, and "Save the page as PDF and import it."
    detail: str
    error_code: Literal["web_page_unavailable"]


class KbClassifyLink(_Request):
    url: str = Field(min_length=1, max_length=4096)
    #: Ask the video tool for duration/availability (videos on supported hosts only).
    probe: bool = True


class KbMaterialAdded(BaseModel):
    material: KbMaterialSummary
    #: Fragments kept out of processing because they read like instructions for an AI.
    excluded_count: int
    #: Hidden content removed before anything was stored as text (layer 2 findings).
    hidden_count: int
    #: Why the material is ``failed`` (e.g. a scanned PDF), else ``null``.
    failure_reason: str | None
    #: Verified pages of a saved local PDF with no extracted text, for visual attachment intake.
    saved_pdf_page_count: int | None = Field(default=None, gt=0)
    #: Mode ``both``: the video material added beside the article (``null`` otherwise or if it failed).
    video: KbMaterialSummary | None
    #: Mode ``both``: why the video could not be added (the article was added).
    video_failure_reason: str | None
    #: N2: the same DOI, address or file is already in the library: ``material`` is that one, nothing
    #: new was stored and no ingest started ("This is already in your library · Open it"). HTTP 200.
    already_in_library: bool = False
    #: Mode ``both``: ``video`` is the video already in the library (nothing was imported).
    video_already_in_library: bool = False


class KbLinkInfo(BaseModel):
    kind: KbLinkKind
    url: str
    domain: str
    #: "YouTube · 1:12:30", "habr.com · article".
    label: str
    platform: KbVideoPlatform | None
    video_id: str | None
    title: str | None
    duration_ms: int | None
    #: False when SKAZ can't add the link as this kind (e.g. a video on another site).
    supported: bool
    note: str | None
    #: The page embeds a video from YouTube, VK Video, RuTube or Vimeo: ask text / video / both.
    embedded_video: KbLinkInfo | None


class KbFragmentLocation(BaseModel):
    index: int | None
    page: int | None
    start_ms: int | None
    #: "paragraph 3", "page 12", "08:12".
    label: str


class KbExcludedFragment(BaseModel):
    seg: int
    #: ``seg-<n>``.
    id: str
    reason: str
    rules: list[str]
    score: float
    #: The text that triggered the detector.
    found: str
    location: KbFragmentLocation
    text_hash: str
    detected_at: str


class KbRestoredFragment(BaseModel):
    seg: int
    text_hash: str
    restored_at: str


class KbHiddenFinding(BaseModel):
    kind: KbHiddenKind
    detail: str
    #: The removed content, invisible characters spelled out as ``<U+200B>``.
    original: str
    index: int | None
    page: int | None
    element: str | None
    #: The hidden content itself reads like an instruction for an AI.
    instruction: bool


class KbMaterialGuard(BaseModel):
    material_id: str
    excluded: list[KbExcludedFragment]
    restored: list[KbRestoredFragment]
    hidden: list[KbHiddenFinding]
    failure_reason: str | None
