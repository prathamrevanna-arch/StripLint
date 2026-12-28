"""StripLint FastAPI application entrypoint.

Run locally with:
  uv run fastapi dev backend/api/main.py
"""

from __future__ import annotations

import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.api.routes import router

DEFAULT_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
]


def _allowed_origins() -> list[str]:
    extra = os.getenv("STRIPLINT_CORS_ORIGINS", "")
    parsed = [item.strip() for item in extra.split(",") if item.strip()]
    return list(dict.fromkeys(DEFAULT_ORIGINS + parsed))


app = FastAPI(
    title="StripLint API",
    version="0.1.0",
    description=(
        "Deterministic packaging artwork audit and Gemini-assisted extraction API "
        "(mock stub backed by shared/schemas/fixtures/)."
    ),
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(router)
