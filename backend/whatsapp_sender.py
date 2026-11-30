import logging
from typing import Optional

import httpx

from backend.config import settings

logger = logging.getLogger(__name__)

BOT_URL = settings.WHATSAPP_BOT_URL


async def send_text(phone: str, text: str):
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                f"{BOT_URL}/send/text",
                json={"phone": phone, "text": text},
            )
            response.raise_for_status()
            logger.info(f"Text sent to {phone}")
    except Exception as e:
        logger.error(f"Failed to send text to {phone}: {e}")
        raise


async def send_voice_note(phone: str, audio_path: str):
    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            response = await client.post(
                f"{BOT_URL}/send/audio",
                json={"phone": phone, "audio_path": audio_path},
            )
            response.raise_for_status()
            logger.info(f"Voice note sent to {phone}")
    except Exception as e:
        logger.error(f"Failed to send voice note to {phone}: {e}")
        raise


async def send_button_message(phone: str, text: str, buttons: list[str]):
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                f"{BOT_URL}/send/buttons",
                json={"phone": phone, "text": text, "buttons": buttons},
            )
            response.raise_for_status()
            logger.info(f"Button message sent to {phone}")
    except Exception as e:
        logger.error(f"Failed to send button message to {phone}: {e}")
        raise


async def send_document(phone: str, file_path: str, file_name: str = None, caption: str = None):
    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            payload = {"phone": phone, "file_path": file_path}
            if file_name:
                payload["file_name"] = file_name
            if caption:
                payload["caption"] = caption
            response = await client.post(
                f"{BOT_URL}/send/document",
                json=payload,
            )
            response.raise_for_status()
            logger.info(f"Document sent to {phone}: {file_name or file_path}")
    except Exception as e:
        logger.error(f"Failed to send document to {phone}: {e}")
        raise


async def send_text_confirmed(phone: str, text: str) -> bool:
    """Send text and wait until WhatsApp actually accepted it. Returns delivered."""
    async with httpx.AsyncClient(timeout=180.0) as client:
        response = await client.post(f"{BOT_URL}/send/text-confirmed", json={"phone": phone, "text": text})
        response.raise_for_status()
        return bool(response.json().get("delivered"))


async def send_video_confirmed(phone: str, file_path: str, caption: str = None) -> bool:
    """Send a video and wait until WhatsApp actually accepted it. Returns delivered."""
    payload = {"phone": phone, "file_path": file_path}
    if caption:
        payload["caption"] = caption
    async with httpx.AsyncClient(timeout=420.0) as client:
        response = await client.post(f"{BOT_URL}/send/video", json=payload)
        response.raise_for_status()
        return bool(response.json().get("delivered"))


async def send_image_confirmed(phone: str, file_path: str, caption: str = None) -> bool:
    """Send an image and wait until WhatsApp actually accepted it. Returns delivered."""
    payload = {"phone": phone, "file_path": file_path}
    if caption:
        payload["caption"] = caption
    async with httpx.AsyncClient(timeout=300.0) as client:
        response = await client.post(f"{BOT_URL}/send/image", json=payload)
        response.raise_for_status()
        return bool(response.json().get("delivered"))
