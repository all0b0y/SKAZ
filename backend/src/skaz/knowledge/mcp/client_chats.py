"""Client-plane actions. No access to the owner's chat context builder or engine registry."""
from __future__ import annotations

import json
from typing import TYPE_CHECKING, Annotated, Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ...native_io import disk_call
from ..agents.engine import BuiltinEngineId
from ..agents.tools import ToolOutcome, input_schema
from ..chats.model import Chat
from ..chats.text import utc_now
from ..ids import new_id
from ..permissions.search_rules import ChatRules
from .clients import McpClientGrants, McpClientScope

if TYPE_CHECKING:
    from ..chats.service import ChatService

Id = Annotated[str, Field(min_length=1, max_length=128)]


class _Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class Open(_Input):
    engine: BuiltinEngineId
    chat_id: Id | None = None


class Read(_Input):
    chat_id: Id
    after: int = Field(default=0, ge=0, le=2**63 - 1)
    limit: int = Field(default=10, ge=1, le=25)


class Start(_Input):
    chat_id: Id
    request_id: Id
    text: str = Field(min_length=1, max_length=16000)


_ACTIONS: dict[str, tuple[type[_Input], str]] = {
    'skaz_chat_open': (Open, 'Open a client chat for the chosen agent. An unowned chat ID starts a '
                             'separate chat with no previous messages or native session.'),
    'skaz_chat_read': (Read, 'Read this client’s own chat messages and outcomes after the sequence cursor.'),
    'skaz_chat_start': (Start, 'Ask the chosen agent in this client chat. Reuse the same request_id '
                               'when retrying. No personal tools or previous personal chat are shared.'),
}


def _json(data: dict[str, Any]) -> ToolOutcome:
    return ToolOutcome(json.dumps(data, ensure_ascii=False))


class ClientChats:
    def __init__(self, chats: ChatService, clients: McpClientGrants) -> None:
        self.chats = chats
        self.clients = clients

    @staticmethod
    def specs() -> list[dict[str, Any]]:
        return [{'name': name, 'description': description, 'inputSchema': input_schema(model),
                 'annotations': {'readOnlyHint': model is Read, 'destructiveHint': False,
                                 'idempotentHint': model is not Open, 'openWorldHint': model is Start}}
                for name, (model, description) in _ACTIONS.items()]

    async def call(self, scope: McpClientScope, name: str, arguments: dict[str, Any]) -> ToolOutcome:
        try:
            args = _ACTIONS[name][0].model_validate(arguments)
        except ValidationError:
            return ToolOutcome('Invalid arguments for this client chat action. Check its schema.', True)
        if not scope.chat_control or not await disk_call(self.clients.active, scope):
            return ToolOutcome('This client no longer has chat access.', True)
        try:
            if isinstance(args, Open):
                chat_id, history = await disk_call(self.open, scope, args)
                if history != 'continued':
                    self.chats.client_changed(chat_id)
                return _json({'chat_id': chat_id, 'history': history})
            assert isinstance(args, Read | Start)
            if not await disk_call(self.owns, scope, args.chat_id):
                return ToolOutcome('This chat is not available to the client. Open a separate chat.', True)
            if isinstance(args, Read):
                return _json(await disk_call(self.read, scope, args))
            return ToolOutcome('Task not started: this harness cannot guarantee isolation from personal '
                               'tools for an external client. Reading granted materials is still available.',
                               is_error=True)
        except ValueError as error:
            return ToolOutcome(str(error), True)

    def owns(self, scope: McpClientScope, chat_id: str) -> bool:
        # Never inspect even the title or existence of a personal/foreign chat to make this decision.
        with self.clients.kb.db.read() as db:
            return db.execute('SELECT 1 FROM mcp_client_chats '
                              'WHERE chat_id=? AND client_id=? AND library_id=?',
                              (chat_id, scope.client_id, scope.library_stamp[0])).fetchone() is not None

    def open(self, scope: McpClientScope, args: Open) -> tuple[str, str]:
        if args.chat_id and self.owns(scope, args.chat_id):
            existing = self.chats.repo.get(args.chat_id)
            if existing is not None and existing.engine == args.engine:
                return existing.id, 'continued'
        now = utc_now()
        chat = Chat(id=new_id('chat'), title='External client chat', title_auto=False, pinned=False,
                    engine=args.engine, model=None, effort=None, recording_material_id=None, folder_ids=(),
                    unread=False, last_preview='', created_at=now, updated_at=now, client_managed=True)
        rules = ChatRules(sources_only=True, sources=tuple(sorted(scope.material_ids)))
        self.chats.repo.create(chat, client_binding=(scope.client_id, scope.library_stamp[0]),
                               search_rules=rules)
        return chat.id, 'separate' if args.chat_id else 'new'

    def read(self, scope: McpClientScope, args: Read) -> dict[str, Any]:
        # Only user/assistant text. Never resolve Wiki, Me, frames, titles or files as the desktop owner.
        with self.clients.kb.db.read() as db:
            rows = db.execute(
                'SELECT m.seq,m.role,m.state,m.parts FROM chat_messages m JOIN mcp_client_chats c '
                'ON c.chat_id=m.chat_id WHERE c.client_id=? AND c.library_id=? AND m.chat_id=? '
                "AND m.role IN ('user','assistant') AND m.seq>? ORDER BY m.seq LIMIT ?",
                (scope.client_id, scope.library_stamp[0], args.chat_id, args.after, args.limit+1),
            ).fetchall()
        messages = [{'seq': r['seq'], 'role': r['role'], 'state': r['state'],
                     'text': ''.join(p['text'] for p in json.loads(r['parts']) if p.get('type') == 'text')}
                    for r in rows[:args.limit]]
        return {'chat_id': args.chat_id, 'messages': messages,
                'next_after': messages[-1]['seq'] if len(rows) > args.limit else None}
