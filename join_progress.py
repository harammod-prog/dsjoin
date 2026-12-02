"""Per-guild join-progress tracking, persisted to a JSON file so it survives restarts.

Every worker in this process shares one event loop (see run_multi_worker's docstring),
so a single JSON file guarded by an asyncio.Lock is enough — no cross-process locking
is needed. Each call re-reads the file from disk first so every worker always sees the
latest state instead of a possibly-stale per-instance cache.
"""
import asyncio
import json
import os
from datetime import datetime, timezone
from typing import Optional

STAGES = ('full_verified', 'terms_accepted', 'captcha_solved', 'joined_only', 'needs_manual')


class JoinProgressTracker:
    """Tracks the furthest onboarding stage reached for each guild.

    One entry per guild_id. Recording again for the same guild_id replaces its existing
    entry (in whichever stage bucket it was in) rather than adding a duplicate, so only
    the most recent attempt is kept. Entries are never dropped just because a server was
    removed from servers.txt — only an explicit record() call ever changes an entry.
    """

    def __init__(self, path: str):
        self.path = path
        self._lock = asyncio.Lock()

    def _read(self) -> dict:
        if os.path.exists(self.path):
            try:
                with open(self.path, 'r', encoding='utf-8') as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict) and isinstance(loaded.get('groups'), dict):
                    groups = loaded['groups']
                    return {'groups': {s: list(groups.get(s) or []) for s in STAGES}}
            except (json.JSONDecodeError, OSError):
                pass
        return {'groups': {s: [] for s in STAGES}}

    def _write(self, data: dict) -> None:
        tmp_path = f'{self.path}.tmp'
        with open(tmp_path, 'w', encoding='utf-8') as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, self.path)

    async def record(self, *, guild_id: str, guild_name: str, invite: str, account_tag: str,
                      reason: str, stage: str, joined_at: Optional[str] = None) -> None:
        """Upsert the progress entry for `guild_id`. Moves it to `stage` regardless of
        which bucket it was previously in, and always overwrites with the latest attempt."""
        if stage not in STAGES:
            raise ValueError(f'Unknown progress stage: {stage!r} (expected one of {STAGES})')
        guild_id = str(guild_id)
        entry = {
            'guild_id': guild_id,
            'guild_name': guild_name or '',
            'invite': invite or '',
            'account_tag': account_tag or '',
            'reason': reason or '',
            'joined_at': joined_at or datetime.now(timezone.utc).isoformat(),
        }
        async with self._lock:
            data = self._read()
            for s in STAGES:
                data['groups'][s] = [e for e in data['groups'][s] if e.get('guild_id') != guild_id]
            data['groups'][stage].append(entry)
            self._write(data)

    async def groups(self) -> dict:
        """Return {stage: [entries]} for every stage."""
        async with self._lock:
            return self._read()['groups']

    async def stage_for_guild(self, guild_id: str) -> Optional[str]:
        guild_id = str(guild_id)
        async with self._lock:
            data = self._read()
        for s in STAGES:
            for e in data['groups'][s]:
                if e.get('guild_id') == guild_id:
                    return s
        return None

    async def stage_for_invite(self, invite: str) -> Optional[str]:
        if not invite:
            return None
        async with self._lock:
            data = self._read()
        for s in STAGES:
            for e in data['groups'][s]:
                if e.get('invite') == invite:
                    return s
        return None
