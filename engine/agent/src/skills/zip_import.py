"""Import Agent Skills-style SKILL.md packages from a zip into DomainSkill drafts.

Zip is an authoring/import format only — runtime still uses DB DomainSkill rows.
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass
from pathlib import PurePosixPath

import yaml

from src.schemas.domain_config import SkillCreateRequest

MAX_ZIP_BYTES = 5 * 1024 * 1024
MAX_SKILLS_PER_ZIP = 50
MAX_SKILL_MD_BYTES = 512 * 1024

_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.DOTALL)


class SkillZipImportError(ValueError):
    """Raised when the zip cannot be accepted (empty, too large, zip-slip, etc.)."""


@dataclass(frozen=True)
class ParsedSkillFile:
    path: str
    draft: SkillCreateRequest


@dataclass(frozen=True)
class SkillZipParseResult:
    drafts: list[ParsedSkillFile]
    errors: list[tuple[str, str]]  # (path, reason)


def _is_safe_zip_member(name: str) -> bool:
    if not name or name.endswith("/"):
        return False
    # Zip slip / absolute paths
    if name.startswith("/") or name.startswith("\\"):
        return False
    parts = PurePosixPath(name.replace("\\", "/")).parts
    if any(p == ".." for p in parts):
        return False
    return not PurePosixPath(name).is_absolute()


def _basename_is_skill_md(name: str) -> bool:
    return PurePosixPath(name.replace("\\", "/")).name.lower() == "skill.md"


def _is_root_level_md(name: str) -> bool:
    path = PurePosixPath(name.replace("\\", "/"))
    return len(path.parts) == 1 and path.suffix.lower() == ".md"


def _folder_fallback_name(path: str) -> str:
    p = PurePosixPath(path.replace("\\", "/"))
    if p.parent.parts:
        return p.parent.name
    return p.stem


def parse_skill_markdown(text: str, *, path: str) -> SkillCreateRequest:
    """Parse SKILL.md (optional YAML frontmatter) into a create request."""
    name = _folder_fallback_name(path)
    description = ""
    body = text

    match = _FRONTMATTER_RE.match(text)
    if match:
        raw_meta, body = match.group(1), match.group(2)
        try:
            meta = yaml.safe_load(raw_meta) or {}
        except yaml.YAMLError as exc:
            raise SkillZipImportError(f"{path}: invalid YAML frontmatter ({exc})") from exc
        if not isinstance(meta, dict):
            raise SkillZipImportError(f"{path}: frontmatter must be a YAML mapping")
        if meta.get("name"):
            name = str(meta["name"]).strip()
        if meta.get("description") is not None:
            description = str(meta["description"]).strip()

    name = (name or "").strip()
    if not name:
        raise SkillZipImportError(f"{path}: skill name is required")
    instructions = (body or "").strip()
    if not instructions:
        raise SkillZipImportError(f"{path}: skill instructions (markdown body) are required")

    return SkillCreateRequest(
        name=name[:200],
        description=description[:2000],
        instructions=instructions[:50000],
        enabled=True,
    )


def parse_skills_zip(data: bytes) -> SkillZipParseResult:
    if len(data) > MAX_ZIP_BYTES:
        raise SkillZipImportError(
            f"Zip exceeds maximum size of {MAX_ZIP_BYTES // (1024 * 1024)} MB."
        )
    if not data:
        raise SkillZipImportError("Zip file is empty.")

    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise SkillZipImportError("File is not a valid zip archive.") from exc

    with zf:
        # Reject zip-slip members early
        for info in zf.infolist():
            if info.is_dir():
                continue
            if not _is_safe_zip_member(info.filename):
                raise SkillZipImportError(f"Unsafe path in zip (rejected): {info.filename!r}")

        skill_md_names = [
            info.filename
            for info in zf.infolist()
            if not info.is_dir() and _basename_is_skill_md(info.filename)
        ]
        targets = skill_md_names
        if not targets:
            targets = [
                info.filename
                for info in zf.infolist()
                if not info.is_dir() and _is_root_level_md(info.filename)
            ]

        if not targets:
            raise SkillZipImportError(
                "No SKILL.md packages found in zip "
                "(expected **/SKILL.md, or root-level *.md with frontmatter)."
            )

        drafts: list[ParsedSkillFile] = []
        errors: list[tuple[str, str]] = []

        for name in sorted(targets):
            if len(drafts) >= MAX_SKILLS_PER_ZIP:
                errors.append(
                    (
                        name,
                        f"Skipped: zip already yielded {MAX_SKILLS_PER_ZIP} skills "
                        "(maximum per upload).",
                    )
                )
                continue
            info = zf.getinfo(name)
            if info.file_size > MAX_SKILL_MD_BYTES:
                errors.append((name, "File too large to import as a skill."))
                continue
            try:
                raw = zf.read(name)
            except Exception as exc:
                errors.append((name, f"Could not read file: {exc}"))
                continue
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                errors.append((name, "File is not valid UTF-8 text."))
                continue
            try:
                draft = parse_skill_markdown(text, path=name)
            except SkillZipImportError as exc:
                errors.append((name, str(exc)))
                continue
            drafts.append(ParsedSkillFile(path=name, draft=draft))

        if not drafts and errors:
            # All candidates failed parse — still a hard failure if nothing usable
            raise SkillZipImportError(
                "No importable skills in zip. " + "; ".join(f"{p}: {r}" for p, r in errors[:5])
            )
        if not drafts:
            raise SkillZipImportError("No importable skills in zip.")

        return SkillZipParseResult(drafts=drafts, errors=errors)
