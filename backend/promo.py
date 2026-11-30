"""Nirog Naari app broadcast.

Sends the app video + a warm message to everyone who has ever messaged the
clinic, slowly over many days, and to every new patient once their first chat
goes quiet. Built to keep the WhatsApp number safe:

- only people who messaged us first (never cold numbers), most recent first
- one person per tick, a random 6-14 min gap, only 10:30-19:30 IST
- a daily cap that starts small (20) and ramps up (+5/day, max 50)
- never while a patient is mid-conversation (30 min quiet first)
- greeting varies and uses the patient's name, so messages aren't identical
- each number gets it once; pauses for the day after repeated failures
- the owner can send "promo status" / "promo stop" / "promo start" on WhatsApp
"""
import asyncio
import logging
import os
import random
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import httpx

from backend.config import settings
from backend.database import get_db, save_conversation

logger = logging.getLogger(__name__)

TZ = ZoneInfo(settings.CLINIC_TIMEZONE)
MAX_ATTEMPTS = 2
PAUSE_AFTER_FAILURES = 3
# Clinic/test numbers that must never get the broadcast
_EXCLUDED_EXTRA = {"919876543210", "918595454097", "918595954095", "918595954097"}

VIDEO_CAPTION = "🌸 Nirog Naari app – Dr. Deepika Singh ki taraf se aapke liye"

GREETINGS = [
    "Namaste {name} 🌸",
    "Namaste {name} 🙏",
    "Hello {name} 🌷",
]

MESSAGE_BODY = """Dr. Deepika Singh ki taraf se aapke liye ek khushkhabri 💐

Humne har mahila aur beti ke liye *Nirog Naari* app banaya hai – aur ise download karna bilkul *FREE* hai 🎉

📱 *Is app mein aap kya kar sakti hain:*

🩺 *Dr. Deepika se judiye*
• Clinic visit ya online video consultation (₹199) book karein
• Sirf ₹9 mein Dr. Deepika se apna sawaal poochhein – 24 ghante mein unka likha hua jawab. Jawab na aaye to ₹9 wapas
• Apni prescription app mein hi dekhein

🌸 *Apni sehat ka dhyan rakhein*
• Period tracker – agla period aur fertile days ka andaaza
• Pregnancy tracker – har hafte ki jaankari aur due date
• PCOS check, BMI, aur weight, BP, sugar ka record

🧪 *Lab report aasaan bhasha mein*
• Report ki photo lijiye, har value simple shabdon mein samjhiye
• Purani aur nayi report compare karein

💊 *Aur bhi bahut kuch*
• Dawai ka reminder – ek tap mein "Taken"
• PCOS, pregnancy, thyroid ke diet plans
• Dr. Deepika ke health videos

🔒 Aapki jaankari safe aur private rehti hai. App Hindi aur English dono mein hai.

👇 *Abhi download kijiye:*
{link}

Apni maa, behen aur saheliyon ke saath bhi zaroor share kijiye 💕
Swasth rahiye, khush rahiye 🌷
– Dr. Deepika Singh Clinic"""

_tick_lock = asyncio.Lock()
_next_send_at: datetime | None = None
_consecutive_failures = 0


# ── helpers ──────────────────────────────────────────────────────────────

def _now() -> datetime:
    return datetime.now(TZ)


def _digits(phone: str) -> str:
    return "".join(ch for ch in (phone or "") if ch.isdigit())


def _excluded_numbers() -> set[str]:
    nums = {_digits(p) for p in settings.PROMO_ADMIN_PHONES}
    nums |= {_digits(settings.CLINIC_WHATSAPP), _digits(settings.DOCTOR_PHONE)}
    nums |= _EXCLUDED_EXTRA
    nums |= {_digits(p) for p in os.getenv("PROMO_EXCLUDE_PHONES", "").split(",")}
    return {n for n in nums if n}


def _get_setting(key: str) -> str | None:
    conn = get_db()
    try:
        row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else None
    finally:
        conn.close()


def _set_setting(key: str, value: str | None):
    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )
        conn.commit()
    finally:
        conn.close()


def _launch_at_utc() -> str:
    """When the broadcast started. Patients first seen after this are 'new'."""
    launch = _get_setting("promo_launch_at_utc")
    if not launch:
        launch = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        _set_setting("promo_launch_at_utc", launch)
    return launch


def video_path() -> str:
    return os.path.abspath(settings.PROMO_VIDEO_PATH)


def _patient_first_name(phone: str) -> str | None:
    conn = get_db()
    try:
        row = conn.execute("SELECT name FROM patients WHERE phone = ?", (phone,)).fetchone()
    finally:
        conn.close()
    name = (row["name"] if row else "") or ""
    first = name.strip().split(" ")[0] if name.strip() else ""
    if not first or not first.replace(".", "").isalpha() or len(first) < 2:
        return None
    return first.capitalize()


def build_message(phone: str) -> str:
    first = _patient_first_name(phone)
    name = f"{first} ji" if first else "ji"
    greeting = random.choice(GREETINGS).format(name=name)
    return f"{greeting}\n\n" + MESSAGE_BODY.format(link=settings.PROMO_APP_LINK)


def _in_window(now: datetime) -> bool:
    start = datetime.strptime(settings.PROMO_WINDOW_START, "%H:%M").time()
    end = datetime.strptime(settings.PROMO_WINDOW_END, "%H:%M").time()
    return start <= now.time() <= end


def _sent_today(now: datetime) -> int:
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM app_promo WHERE status = 'sent' AND substr(sent_at, 1, 10) = ?",
            (now.strftime("%Y-%m-%d"),),
        ).fetchone()
        return row["n"]
    finally:
        conn.close()


def _daily_cap(now: datetime) -> int:
    """Starts at PROMO_START_PER_DAY on the first sending day, +RAMP each day."""
    conn = get_db()
    try:
        row = conn.execute(
            "SELECT MIN(substr(sent_at, 1, 10)) AS d FROM app_promo WHERE status = 'sent' AND is_new_patient = 0"
        ).fetchone()
    finally:
        conn.close()
    day_index = 0
    if row and row["d"]:
        day_index = max(0, (now.date() - datetime.strptime(row["d"], "%Y-%m-%d").date()).days)
    return min(settings.PROMO_MAX_PER_DAY, settings.PROMO_START_PER_DAY + settings.PROMO_RAMP_PER_DAY * day_index)


def _candidates(limit: int = 1) -> list[dict]:
    """People who messaged us, haven't had the app message, and are not mid-chat.

    New patients (first message after launch) come first, then everyone else,
    most recently active first. Numbers that failed once come last.
    """
    launch = _launch_at_utc()
    excluded = _excluded_numbers()
    conn = get_db()
    try:
        rows = conn.execute(
            f"""
            SELECT c.phone,
                   MIN(CASE WHEN c.role = 'user' AND c.sender_type = 'patient' THEN c.created_at END) AS first_seen,
                   MAX(c.created_at) AS last_activity,
                   COALESCE(p.attempts, 0) AS attempts
            FROM conversations c
            LEFT JOIN app_promo p ON p.phone = c.phone
            WHERE c.phone GLOB '91[6-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
              AND (p.phone IS NULL OR (p.status = 'retry' AND p.attempts < {MAX_ATTEMPTS}))
            GROUP BY c.phone
            HAVING first_seen IS NOT NULL
               AND last_activity < datetime('now', ?)
            ORDER BY (first_seen >= ?) DESC, attempts ASC, last_activity DESC
            """,
            (f"-{settings.PROMO_QUIET_MINUTES} minutes", launch),
        ).fetchall()
    finally:
        conn.close()
    out = []
    for r in rows:
        if r["phone"] in excluded:
            continue
        out.append({**dict(r), "is_new": r["first_seen"] >= launch})
        if len(out) >= limit:
            break
    return out


def _record(phone: str, status: str, is_new: bool, error: str | None = None):
    conn = get_db()
    try:
        sent_at = _now().isoformat(timespec="seconds") if status == "sent" else None
        conn.execute(
            """
            INSERT INTO app_promo (phone, status, attempts, is_new_patient, sent_at, last_error)
            VALUES (?, ?, 1, ?, ?, ?)
            ON CONFLICT(phone) DO UPDATE SET
                status = excluded.status,
                attempts = app_promo.attempts + 1,
                sent_at = COALESCE(excluded.sent_at, app_promo.sent_at),
                last_error = excluded.last_error
            """,
            (phone, status, int(is_new), sent_at, error),
        )
        conn.commit()
    finally:
        conn.close()


def _last_sent_at() -> datetime | None:
    conn = get_db()
    try:
        row = conn.execute("SELECT MAX(sent_at) AS t FROM app_promo WHERE status = 'sent'").fetchone()
    finally:
        conn.close()
    if row and row["t"]:
        return datetime.fromisoformat(row["t"])
    return None


def _random_gap() -> timedelta:
    return timedelta(minutes=random.uniform(settings.PROMO_MIN_GAP_MINUTES, settings.PROMO_MAX_GAP_MINUTES))


async def _bot_connected() -> bool:
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            r = await client.get(f"{settings.WHATSAPP_BOT_URL}/status")
            return bool(r.json().get("connected"))
    except Exception:
        return False


async def send_promo_to(phone: str, message: str) -> tuple[bool, str | None]:
    """Video first, then the message (so the text with the link shows last)."""
    from backend.whatsapp_sender import send_text_confirmed, send_video_confirmed

    try:
        if not await send_video_confirmed(phone, video_path(), VIDEO_CAPTION):
            return False, "video not delivered"
        await asyncio.sleep(random.uniform(4, 9))
        if not await send_text_confirmed(phone, message):
            return False, "text not delivered (video was sent)"
        return True, None
    except Exception as e:
        return False, str(e)[:300]


async def _notify_admins(text: str):
    from backend.whatsapp_sender import send_text

    for admin in settings.PROMO_ADMIN_PHONES:
        try:
            await send_text(_digits(admin), text)
        except Exception as e:
            logger.error(f"[promo] Could not notify admin {admin}: {e}")


# ── scheduler tick ───────────────────────────────────────────────────────

async def run_app_promo_tick():
    """Runs every 2 minutes; sends to at most one person per tick."""
    global _next_send_at, _consecutive_failures

    if _tick_lock.locked():
        return
    async with _tick_lock:
        if not settings.PROMO_ENABLED:
            return
        now = _now()
        if not _in_window(now):
            return
        if (_get_setting("promo_paused_until") or "") > now.strftime("%Y-%m-%d"):
            return
        if not os.path.exists(video_path()):
            return  # waiting for the owner to send the app video on WhatsApp

        if _next_send_at is None:
            last = _last_sent_at()
            _next_send_at = (last + _random_gap()) if last else now
        if now < _next_send_at:
            return

        if _sent_today(now) >= _daily_cap(now):
            return
        if not await _bot_connected():
            return

        candidates = _candidates(limit=1)
        if not candidates:
            return
        c = candidates[0]
        phone = c["phone"]
        message = build_message(phone)

        ok, err = await send_promo_to(phone, message)
        if ok:
            _record(phone, "sent", c["is_new"])
            save_conversation(phone, "assistant", message)
            _consecutive_failures = 0
            logger.info(
                f"[promo] App message sent to {phone} ({'new patient' if c['is_new'] else 'existing'}); "
                f"today {_sent_today(now)}/{_daily_cap(now)}"
            )
        else:
            final = c["attempts"] + 1 >= MAX_ATTEMPTS
            _record(phone, "failed" if final else "retry", c["is_new"], err)
            _consecutive_failures += 1
            logger.warning(f"[promo] Send to {phone} failed ({err}); consecutive failures {_consecutive_failures}")
            if _consecutive_failures >= PAUSE_AFTER_FAILURES:
                tomorrow = (now + timedelta(days=1)).strftime("%Y-%m-%d")
                _set_setting("promo_paused_until", tomorrow)
                _consecutive_failures = 0
                logger.error(f"[promo] {PAUSE_AFTER_FAILURES} failures in a row - broadcast paused until {tomorrow}")
                await _notify_admins(
                    f"⚠️ App broadcast paused until tomorrow: {PAUSE_AFTER_FAILURES} sends failed in a row "
                    f"(last error: {err}). It resumes by itself tomorrow, or send 'promo start'."
                )

        _next_send_at = _now() + _random_gap()


# ── owner controls ───────────────────────────────────────────────────────

def status_text() -> str:
    now = _now()
    conn = get_db()
    try:
        counts = {r["status"]: r["n"] for r in conn.execute(
            "SELECT status, COUNT(*) AS n FROM app_promo GROUP BY status")}
    finally:
        conn.close()
    remaining = len(_candidates(limit=100000))
    paused = _get_setting("promo_paused_until") or ""
    lines = [
        "📊 *App broadcast status*",
        f"State: {'ON ✅' if settings.PROMO_ENABLED else 'STOPPED ⏸'}"
        + (f" (paused until {paused})" if paused > now.strftime('%Y-%m-%d') else ""),
        f"Video: {'saved ✅' if os.path.exists(video_path()) else 'missing ❌ – send the app video here'}",
        f"Sent so far: {counts.get('sent', 0)}",
        f"Sent today: {_sent_today(now)} / {_daily_cap(now)}",
        f"Still to send: ~{remaining}",
        f"Failed: {counts.get('failed', 0) + counts.get('retry', 0)}",
        f"Sending hours: {settings.PROMO_WINDOW_START}–{settings.PROMO_WINDOW_END}",
    ]
    return "\n".join(lines)


def handle_command(action: str) -> str:
    global _next_send_at
    if action == "stop":
        settings.update_setting("PROMO_ENABLED", "false")
        return "⏸ App broadcast STOPPED. Nothing more will be sent until you send 'promo start'."
    if action == "start":
        settings.update_setting("PROMO_ENABLED", "true")
        _set_setting("promo_paused_until", None)
        _next_send_at = None
        return "▶️ App broadcast ON. It sends slowly during sending hours.\n\n" + status_text()
    return status_text()


async def send_preview(admin_phone: str):
    """After the owner sends the video: show exactly what patients will get."""
    from backend.whatsapp_sender import send_text

    ok, err = await send_promo_to(admin_phone, build_message(admin_phone))
    if not ok:
        await send_text(admin_phone, f"✅ Video saved, but the preview failed to send: {err}")
        return
    await asyncio.sleep(3)
    await send_text(
        admin_phone,
        "👆 This is exactly what patients will get (with their own name).\n\n"
        + status_text()
        + "\n\nSend 'promo stop' anytime to pause, 'promo status' to check.",
    )
