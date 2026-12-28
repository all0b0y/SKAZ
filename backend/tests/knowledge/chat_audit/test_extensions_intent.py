# ruff: noqa: B007, B905, C416, C420, E402, E501, F811, F841, RUF059, RUF100, UP012
from collections import Counter

from skaz.knowledge.extensions.intent import setup_request

REPO = "https://github.com/example-team/meeting-tools"


GUIDE = "https://docs.example.org/guide"


SERVER = "https://docs.example.org/mcp"


FILE = "https://docs.example.org/SKILL.md"


# The expected class is set by the requested result. The URLs are fixture text.
ORDINARY_RU = (
    ("Найди в моей библиотеке конспект семинара.", False),
    ("Сделай карточки по приложенной лекции.", True),
    ("Почему этот MCP не отвечает?", False),
    ("Как подключить MCP в SKAZ?", False),
    ("Не подключай MCP, я только спрашиваю о нём.", False),
    ("Можно ли установить этот скилл без доступа к интернету?", False),
    ("Нужно ли сначала настроить MCP?", False),
    (f"Прочитай документацию на {GUIDE} и объясни схему входа.", False),
    ("Добавь статью об MCP в мою библиотеку.", False),
    ("Добавь интеграцию клеток в оглавление конспекта.", False),
    ("Включи MCP в список сокращений для отчёта.", False),
    ("Сделай тест по главе о том, как установить скилл.", False),
    (f"Проверь орфографию в предложении «Установи скилл {FILE}».", False),
    ("Переведи на английский: «Подключите сервер MCP». ", False),
    ("Установи причину расхождения по материалам конференции.", False),
    ("Установи порядок выступлений по этой программе.", True),
    ("Подскажи, где в настройках отключить скилл.", False),
    ("Отключи скилл Humanizer.", False),
    (f"Посмотри, какие данные принимает MCP на {SERVER}.", False),
    ("Ничего не надо пока устанавливать, сравни эти два подхода.", False),
)


ORDINARY_EN = (
    ("Summarize yesterday's workshop from my library.", False),
    ("Create flashcards from the attached chapter.", True),
    ("How do I connect this MCP server?", False),
    ("Don't install the skill yet; give me a comparison.", False),
    ("Should I install this skill before I start?", False),
    ("When should I set up this MCP connector?", False),
    ("Can you explain why this integration keeps timing out?", False),
    (f"Read {GUIDE} and summarize the steps.", False),
    ("Add this article about MCP to my materials.", False),
    ("Add a table of connectors to the wiki page.", False),
    ("Add MCP to the glossary for this project.", False),
    ("Use the installed Humanizer skill on this paragraph.", False),
    ("Use the MCP connector to find the latest invoice.", False),
    (f"Translate the line 'Install the skill {FILE}' into Russian.", False),
    ("Copyedit the heading 'Set up an MCP server'.", False),
    ("Get the latest receipts from the configured MCP connector.", False),
    ("Enable the Humanizer skill I already installed.", False),
    ("Disable the connector in Settings.", False),
    (f"What does the endpoint {SERVER} do?", False),
    ("Please compare these two documents before I install anything.", True),
)


SETUP_RU = (
    (f"Установи скилл {REPO}", False),
    (f"Пожалуйста, подключи MCP {SERVER}.", False),
    (f"Добавь навык для протоколов: {FILE}.", False),
    (f"Настрой подключение по инструкции {GUIDE}", False),
    ("Поставь, пожалуйста, приложенный SKILL.md.", True),
    ("Установи этот файл", True),
    ("Подключи мои заметки через MCP.", False),
    (f"Нужен этот навык: {REPO}. Пожалуйста, поставь его.", False),
    (f"Хочу установить скилл. Вот ссылка: {REPO}.", False),
    (f"Есть такая документация: {GUIDE}. Подключишь этот сервер?", False),
)


SETUP_EN = (
    (f"Install the skill {REPO}", False),
    (f"Please connect this MCP server: {SERVER}", False),
    (f"Set up the connector using {GUIDE}", False),
    ("Install the attached file.", True),
    (f"Use this link to configure my notes connector: {GUIDE}", False),
    (f"Here's the skill: {REPO}. Please install it.", False),
    ("Could you add the attached SKILL.md to SKAZ?", True),
    (f"I'd like this add-on installed: {FILE}", False),
    (f"Can you get this app connected for me? {SERVER}", False),
    (SERVER, False),
)


def test_setup_request_on_40_ordinary_and_20_setup_phrases():
    failures = []
    counts = Counter()
    groups = (
        ("RU ordinary", ORDINARY_RU, False, 20),
        ("EN ordinary", ORDINARY_EN, False, 20),
        ("RU setup", SETUP_RU, True, 10),
        ("EN setup", SETUP_EN, True, 10),
    )
    for group, corpus, expected, count in groups:
        assert len(corpus) == count
        for i, (text, has_file) in enumerate(corpus, 1):
            actual = setup_request(text, has_file=has_file)
            if actual != expected:
                counts[group] += 1
                failures.append(f"{group} {i}: {text}")
    stats = ", ".join(f"{group}: {counts[group]}/{count}" for group, _, _, count in groups)
    assert not failures, "INTENT_ERRORS " + stats + "\n" + "\n".join(failures)
