"""API v1 router integration."""

from fastapi import APIRouter

from app.api.v1.ambient_bgm import router as ambient_bgm_router
from app.api.v1.audio import router as audio_router
from app.api.v1.characters import router as characters_router
from app.api.v1.config import router as config_router
from app.api.v1.conversations import router as conversations_router
from app.api.v1.health import router as health_router
from app.api.v1.memories import router as memories_router
from app.api.v1.proactive import router as proactive_router
from app.api.v1.profile import router as profile_router
from app.api.v1.providers import router as providers_router
from app.api.v1.scenes import router as scenes_router
from app.api.v1.songs import router as songs_router
from app.api.v1.voice_stream import router as voice_stream_router
from app.api.v1.ws import router as ws_router

api_v1_router = APIRouter(prefix="/api/v1")
api_v1_router.include_router(health_router, prefix="/health", tags=["health"])
api_v1_router.include_router(config_router, prefix="/config", tags=["config"])
api_v1_router.include_router(characters_router, prefix="/characters", tags=["characters"])
api_v1_router.include_router(songs_router, prefix="/characters", tags=["songs"])
api_v1_router.include_router(conversations_router, prefix="/conversations", tags=["conversations"])
api_v1_router.include_router(memories_router, prefix="/memories", tags=["memories"])
api_v1_router.include_router(proactive_router, prefix="/proactive", tags=["proactive"])
api_v1_router.include_router(profile_router, prefix="/profile", tags=["profile"])
api_v1_router.include_router(providers_router, prefix="/providers", tags=["providers"])
api_v1_router.include_router(scenes_router, prefix="/scenes", tags=["scenes"])
api_v1_router.include_router(ambient_bgm_router, prefix="/ambient-bgm", tags=["ambient-bgm"])
api_v1_router.include_router(audio_router, prefix="/audio", tags=["audio"])
api_v1_router.include_router(ws_router, prefix="/ws", tags=["websocket"])
api_v1_router.include_router(voice_stream_router, prefix="/ws", tags=["websocket"])
