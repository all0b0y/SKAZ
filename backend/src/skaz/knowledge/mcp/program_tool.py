"""One composition host for per-turn dynamic tools, MCP runs and independent readers."""
from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any

from pydantic import Field

from ...native_io import disk_call
from ..agents.tools import SkazTool, ToolContext, ToolRegistry, _Args
from ..chats.model import Message, TextPart
from ..chats.service import ChatService
from ..chats.text import utc_now
from ..ids import new_id
from .program import APPROVAL_TOOL, ProgramError, evaluate

NAME = 'skaz_run_program'
# No nested programs, grant/session management, raw execution, or unreviewed domain writes.
OPERATIONS = frozenset({'skaz_search', 'skaz_read_material', 'skaz_get_fragment', 'skaz_mcp_list',
                        APPROVAL_TOOL})


class Program(_Args):
    program_id: str = Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$',
                            description='Keep this ID across retries; completed effects are not replayed.')
    source: str = Field(min_length=1, max_length=8192, description='JSON-only program. Assignments, field '
                        'access, for row in list, if, ==, in, +, call("tool", {...}), and final return.')


def _receipt(chats: ChatService, chat_id: str, program: str, step: int, fingerprint: str,
             operation: str, state: str) -> str | None:
    with chats.kb.db.write() as db:
        key = (chat_id, program, step)
        if state == 'pending':
            previous = db.execute('SELECT fingerprint,state FROM chat_program_steps WHERE '
                                  'chat_id=? AND program_id=? AND step=?', key).fetchone()
            if previous:
                return (str(previous['state']) if previous['fingerprint'] == fingerprint
                        else 'different arguments already reserved')
            db.execute('INSERT INTO chat_program_steps VALUES (?,?,?,?,?,?)',
                       (*key, fingerprint, operation, state))
        else:
            db.execute('UPDATE chat_program_steps SET state=? WHERE chat_id=? AND program_id=? AND step=?',
                       (state, *key))
    return None


def tool(registry: ToolRegistry, chats: ChatService) -> SkazTool:
    async def run(ctx: ToolContext | None, args: Program) -> dict[str, Any]:
        if ctx is None or not ctx.allowed_tools or ctx.live is None:
            return {'status': 'error', 'reason': 'No active capability was supplied for this program.'}
        allowed = ctx.allowed_tools & OPERATIONS
        ref = chats.run_ref(ctx.run_id) if ctx.client_material_ids is None else None
        steps: list[dict[str, Any]] = []

        async def live() -> None:
            if ctx.live is None or not await ctx.live() or (ref and chats.run_input(ref) is None):
                raise ProgramError('The run stopped or access was revoked.')

        async def dispatch(name: str, values: dict[str, Any]) -> Any:
            await live()
            if name not in allowed:
                raise ProgramError('This operation is not granted to this program.')
            effect = name == APPROVAL_TOOL  # Classify conservatively; an MCP hint is not authority.
            step = len(steps) + 1
            fingerprint = hashlib.sha256(json.dumps([name, values], sort_keys=True).encode()).hexdigest()
            if effect:
                if ref is None:
                    raise ProgramError('A current desktop chat and its approval are required.')
                old = await disk_call(_receipt, chats, ref.chat_id, args.program_id, step,
                                      fingerprint, name, 'pending')
                if old is not None:
                    raise ProgramError(f'Step {step} was previously {old}; not repeated.')
            entry: dict[str, Any] = {'step': step, 'tool': name, 'state': 'pending'}
            steps.append(entry)
            status = 'unknown' if effect else 'error'
            try:
                await live()
                result = await registry.call(name, values, ctx)
                data = result.data or {}
                if data.get('status') in ('denied', 'cancelled'):
                    status = data['status']
                    raise ProgramError(f'Step {step}: {status}; no action sent.')
                if result.is_error:
                    raise ProgramError(f'Step {step}: {result.text[:250]}')
                status = 'completed'
                await live()
                return data
            finally:
                entry['state'] = status
                if ref is not None:
                    if effect:
                        await disk_call(_receipt, chats, ref.chat_id, args.program_id, step,
                                        fingerprint, name, status)
                    now = utc_now()
                    summary = TextPart(f'Program {args.program_id}, step {step}: {name} — {status}.')
                    note = Message(id=new_id('msg'), chat_id=ref.chat_id, seq=0, role='system',
                                   state='done', created_at=now, parts=(summary,))
                    saved = await disk_call(chats.repo.add_messages, [note], {})
                    chats.client_changed(ref.chat_id, *saved)
        try:
            async with asyncio.timeout(90):
                value = await evaluate(args.source, dispatch)
                await live()
            result_bytes = len(json.dumps(value, ensure_ascii=False).encode())
            if result_bytes > 16_384:
                return {'status': 'error', 'steps': steps,
                        'reason': 'Result too large. Completed actions are recorded; do not repeat them.'}
            return {'status': 'ok', 'value': value, 'steps': steps}
        except (ProgramError, TimeoutError) as error:
            return {'status': 'error', 'steps': steps, 'reason': str(error) or 'Program timed out.'}

    return SkazTool(NAME, 'Compose granted SKAZ reads or approved external MCP calls. Intermediate JSON '
                    'stays local. Example: r = call("skaz_get_fragment", {"material_id":"mat-…","seg":1})'
                    '\nreturn r["source_url"]. No files, network or environment. Use the direct tool for '
                    'one lookup. Steps/calls/output/time are bounded.', Program, run=run, timeout_s=90,
                    untrusted_result=True)
