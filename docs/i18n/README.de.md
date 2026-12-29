<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/skaz-pond-dark.webp">
  <img src="../images/skaz-pond-light.webp" alt="SKAZ. Eine runde Figur schaut aus einem Teich, auf dem Kopf ein Schmetterling, unten schwimmen Karpfen." width="880">
</picture>

### Das meiste, was du speicherst, geht einfach unter. Hier schwimmt es.

SKAZ macht aus Informationen Wissen, auf dem du aufbauen kannst

[**Website**](https://all0b0y.github.io/SKAZ/) · [**Installation**](#-installation) · [**Agenten**](#-agenten-kümmern-sich-um-den-teich) · [**Funktionen**](#-funktionen) · [**Datenschutz**](#-datenschutz-und-daten) · [**Aufbau**](#-aufbau) · [**Mitmachen**](../../CONTRIBUTING.md)

[![Release](https://img.shields.io/github/v/release/all0b0y/SKAZ?include_prereleases&label=release&color=2c2e31)](https://github.com/all0b0y/SKAZ/releases/latest)
![macOS Apple Silicon](https://img.shields.io/badge/macOS-Apple_Silicon-111111)
![Alpha](https://img.shields.io/badge/status-alpha-orange)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](../../LICENSE)

[English](../../README.md) · [Русский](README.ru.md) · [Español](README.es.md) · **Deutsch** · [简体中文](README.zh-CN.md)

</div>

```bash
curl -fsSL https://raw.githubusercontent.com/all0b0y/SKAZ/main/install.sh | bash
```

<div align="center">

<a href="../images/skaz-film.mp4"><img src="../images/skaz-film.webp" alt="Der Film über SKAZ: Notizen fallen in einen Teich, werden zu Fischen und kommen mit der Seite zurück, von der sie stammen" width="880"></a>

<sub><a href="../images/skaz-film.mp4">Den ganzen Film ansehen</a> · 55 s, mit Ton, auf Englisch</sub>

</div>

---

SKAZ ist eine macOS-App, mit der du Informationen ordnest, Zusammenhänge verstehst und Gelerntes
wieder aufgreifst. Bringe Dateien, Artikel, Notizen, Videos oder gesprochene Inhalte in einer
vernetzten Wissensbasis zusammen. Stelle Fragen mit Verweisen auf deine Quellen, lerne mit
Karteikarten und Tests, wiederhole Gelerntes und erweitere dein Wissen mit neuen Quellen.

Deine Materialien und dein Wiki liegen als Markdown-Dateien in einem Ordner deiner Wahl.

> [!WARNING]
> **Alpha / Early Access.** Rechne mit Fehlern und inkompatiblen Änderungen, auch an gespeicherten
> Daten. Sichere wichtige Exporte. SKAZ ist für macOS auf Apple Silicon gedacht; Windows, Linux und
> Intel-Macs sind nicht geprüft. Die Oberfläche gibt es vorerst nur auf Englisch.

## 💡 Warum SKAZ

Informationen zu speichern heißt noch nicht, sie zu verstehen, zu behalten oder nutzen zu können.
Eine hilfreiche Erklärung verschwindet im Chat, Notizen verlieren ihren Kontext, und der Einstieg
in ein früher vertrautes Thema fällt zunehmend schwer.

SKAZ bringt Quellen, ein vernetztes Wiki, Fragen und Lernen an einem Ort zusammen. Verfolge eine
Idee durch verschiedene Materialien, arbeite eine Erklärung durch, prüfe dein Verständnis und
kehre zum Auffrischen zur Quelle zurück. Neue Perspektiven ergänzen dein vorhandenes Wissen,
und du musst nicht jedes Mal bei null anfangen.

KI kann sich irren. Belege helfen, eine Antwort zu prüfen; sie garantieren nicht, dass sie stimmt.

## 🧭 Von Informationen zu Wissen

### 1. Sammeln

Beginne mit einem PDF, einem Artikel, eigenem Text, einem Video oder einer Audiodatei. Gesprochene
Inhalte kannst du auch live aufnehmen. Das sind verschiedene Wege in dieselbe Bibliothek,
keine getrennten Arbeitsabläufe.

### 2. Ordnen und verstehen

Mache aus Materialien Quellennotizen und verknüpfte Begriffsseiten. Lass dir Zusammenhänge erklären,
vergleiche Ideen und folge Belegen zur Passage, Seite oder Zeitmarke. Quellenbasierte Aussagen,
vom Agenten erschlossene Verbindungen und seine Erklärungen sind getrennt gekennzeichnet.

### 3. Lernen und wiederholen

Bitte um Karteikarten oder einen Test zu einem Material, einer Wiki-Seite oder einem Chat.
Speichere Stapel und Tests im Wiki, wiederhole gespeicherte Karten mit dem FSRS-Algorithmus und
kehre zu schwierigen Themen zurück. Nützliches Wissen soll verfügbar bleiben, statt in einem
Dokument zu liegen, das du nie wieder öffnest.

### 4. Wissen erweitern

Suche mit einer von dir erlaubten Websuche nach weiteren Quellen. Wähle aus, welche Ergebnisse
in die Bibliothek kommen, verknüpfe sie mit deinen Materialien und forsche weiter. Web-Ergebnisse
bleiben von Belegen aus deiner eigenen Bibliothek getrennt.

## 👀 So sieht es aus

### Frag, und die Quelle taucht mit auf

Eine Fußnote öffnet die zitierte Stelle neben der Antwort. So kannst du sie prüfen und weiterlesen.

<img src="../images/app-chat.webp" alt="Ein SKAZ-Chat: eine Antwort über das Vergessen, daneben die markierte Stelle bei Ebbinghaus" width="880">

### Sieh, was zusammenhängt

Jeder Ordner ist eine Insel, und Seiten zu einem Thema stehen beieinander. Wähle eine Seite und sieh, auf welche Gedanken sie trifft.

<img src="../images/app-graph.webp" alt="Der SKAZ-Graph: Inseln für Gedächtnis, Schlaf und Training, mit Linien von der gewählten Seite zu den verknüpften Seiten" width="880">

### Wichtiges kommt zurück

Karten aus deinen Materialien melden sich, wenn es Zeit ist, sie zu wiederholen.

<img src="../images/app-study.webp" alt="Die Study-Ansicht von SKAZ mit fälligen Karten" width="880">

<sub>SKAZ 0.5.1 mit einer vorbereiteten Demo-Bibliothek. Notizen, Antwort und Karten wurden für die Bilder geschrieben.</sub>

## 🫧 Agenten kümmern sich um den Teich

In Explore wohnt eine runde schwarze Figur. Jedes Thema, das du ihr gibst, bekommt einen Spezialisten mit eigenem Gesicht und eigenem Gedächtnis.

<table>
<tr>
<td align="center" width="25%"><img src="../images/agent-finds.png" alt="" width="120"><br><b>Findet Artikel</b></td>
<td align="center" width="25%"><img src="../images/agent-checks.png" alt="" width="120"><br><b>Prüft Zitate</b></td>
<td align="center" width="25%"><img src="../images/agent-asks.png" alt="" width="120"><br><b>Fragt dich</b></td>
<td align="center" width="25%"><img src="../images/agent-tidies.png" alt="" width="120"><br><b>Räumt nachts auf</b></td>
</tr>
<tr>
<td valign="top">Sucht in Runden bei OpenAlex und arXiv, stellt einen Artikel an die erste Stelle und sagt, warum er passt.</td>
<td valign="top">Eine Aussage aus einer Quelle braucht ihr wörtliches Zitat. Ohne Zitat keine Aussage.</td>
<td valign="top">Widersprechen sich zwei Quellen, zeigt er beide Fassungen, und du entscheidest.</td>
<td valign="top">Führt Wiederholungen in den Notizen eines Themas zusammen und schließt Fragen, die eine spätere Notiz beantwortet hat. Das lässt sich rückgängig machen.</td>
</tr>
</table>

<img src="../images/app-explore.webp" alt="Die Explore-Ansicht von SKAZ: die Figur, ein Feld für Fragen und neue Artikel zu zwei Themen" width="880">

## ✨ Funktionen

| | |
|---|---|
| 📚 **Jede Quelle** | PDF, Dokumente, Text- und Markdown-Dateien, Audio- und Videodateien, Webartikel (bereinigt), eingefügter Text beliebiger Länge und Videolinks von YouTube, VK Video, RuTube und Vimeo. Verwende nur Material, das du verarbeiten darfst. |
| 🧠 **Ein lebendiges Wiki** | Notizen zu jeder Quelle, eine Seite pro Begriff über alle Ordner hinweg und gespeicherte Analysen. Jede Aussage ist gekennzeichnet: Zitat aus einer Quelle, vom Agenten gefolgerte Verbindung oder Erklärung des Agenten. Widersprechen sich Quellen, werden beide Fassungen gezeigt, und du entscheidest. |
| 💬 **Chats mit Fußnoten** | Frag zur ganzen Bibliothek oder beschränke einen Chat unter **Search & sources** auf ausgewählte Quellen, mit Ausschlüssen für diesen Chat. Fußnoten öffnen die genaue Stelle einer Aufnahme oder die Seite eines Dokuments. Mit **@** verweist du auf eine Seite, ein Material oder einen Chat. |
| 🧱 **Strukturierte Antworten** | Vergleiche mit anpassbaren Spaltenbreiten, Zeitachsen, Schritte, Definitionen, Begriffskarten, Kennzahlen und Diagramme. Quellenlinks bleiben bei den Elementen, die sie belegen. Kopiere einen Block als Markdown oder wähle ein Element aus, um dazu zu fragen. |
| 🃏 **Karteikarten und Tests** | Bitte um Karteikarten oder einen Test zu einer Seite, einem Material oder einem Chat. Jede richtige Antwort ist durch ein geprüftes Zitat belegt. Karten werden mit FSRS-Wiederholung gelernt; Stapel und Tests lassen sich im Wiki speichern. |
| 🌐 **Websuche, mit deinem OK** | Du siehst die genaue Anfrage vor dem Senden und wählst Allow once, Allow in this chat oder Deny. Die Ergebnisse zeigen die geltenden Website-Regeln; du entscheidest, ob eine Seite in die Bibliothek kommt. Der Agent kann öffentliche Seiten aus genehmigten Suchergebnissen lesen, ohne sie zuerst zu importieren. Lange Seiten werden in begrenzten Teilen desselben Snapshots gelesen. **Add to library** ist eine eigene Aktion; Lesen allein fügt kein Material hinzu. |
| 🧪 **Search Beta** | Aktiviere **Beta search features** unter **Settings → Search** für **Only these sites** (eine Beschränkung) und **Prefer** (eine Präferenz). Standardmäßig aus; Ausschalten pausiert diese Regeln für neue Suchen, behält aber deine Listen. **Never** und die Quellenfilter der Bibliothek bleiben aktiv. |
| 🤖 **Dein Agent** | Wähle in der Desktop-App **Codex**, **Hermes Agent** oder **OpenCode**. Melde dich bei jedem Agenten einzeln an oder weise einen Anbieterschlüssel zu. Wähle pro Chat ein Modell und markiere Favoriten. Agenten lesen die Bibliothek über die Werkzeuge von SKAZ und fragen, bevor sie Wiki-Seiten ändern; diese Änderungen kannst du rückgängig machen. Kleine Ablageentscheidungen kann ein lokales Modell oder OpenRouter übernehmen. |
| 🎙️ **Live-Aufnahme** | Mikrofon, auf Wunsch zusammen mit dem Ton des Macs (Zoom, Videos; macOS 14.2+ und Systemberechtigung nötig). Erkennung mit **Soniox** (Cloud-Streaming, Sprechertrennung, Übersetzung) oder **Whisper auf diesem Computer** (funktioniert offline). SKAZ wechselt den Dienst nie stillschweigend. Eine optionale Prüfung findet wahrscheinliche Erkennungsfehler, korrigiert die sicheren und markiert die zweifelhaften nur. Jede Korrektur lässt sich rückgängig machen. |
| 🗂️ **Dein Wissen bleibt zugänglich** | Materialien und Wiki liegen in einem Ordner mit `.md`-Dateien. Öffne ihn in **Obsidian** oder exportiere als Markdown mit Quellenfußnoten. Deine eigenen Änderungen an Wiki-Seiten sind vor dem Agenten geschützt. |
| 🔄 **Updates** | SKAZ prüft GitHub-Releases beim Start und einmal am Tag und installiert ein geprüftes Update über **Settings → About**. |
| 🎨 **Darstellung** | Helle/dunkle Basis, Akzent, Dichte, Bewegung und optionale Oberflächentöne unter **Settings → Appearance**. Voreinstellungen bieten einen Ausgangspunkt; die Regler bleiben unabhängig. |

## 📦 Installation

Füge das ins Terminal ein (Apple Silicon, macOS 14 oder neuer):

```bash
curl -fsSL https://raw.githubusercontent.com/all0b0y/SKAZ/main/install.sh | bash
```

Das [Skript](../../install.sh) lädt das neueste Release, prüft die SHA-256-Prüfsumme und die
Signatur von SKAZ, installiert SKAZ in „Programme" und öffnet es. Zum Aktualisieren denselben
Befehl erneut ausführen – Bibliothek und Einstellungen bleiben erhalten. SKAZ ist noch nicht von
Apple notarisiert; so installiert öffnet sich die App ohne die Warnung „Apple konnte nicht
überprüfen …".

<details>
<summary><b>Stattdessen per DMG oder PKG installieren</b></summary>
<br>

Lade `SKAZ-<version>-arm64.dmg` (oder das `.pkg`-Installationsprogramm) von
[GitHub Releases](https://github.com/all0b0y/SKAZ/releases/latest), öffne es und ziehe SKAZ in
„Programme". Beim ersten Start meldet macOS, dass SKAZ nicht überprüft werden konnte: Klicke auf
**Fertig**, nicht auf „In den Papierkorb legen". Öffne dann **Systemeinstellungen → Datenschutz &
Sicherheit** und klicke neben der Meldung zu SKAZ auf **Dennoch öffnen**. Das ist einmal pro
heruntergeladenem Build nötig. Schalte die Schutzfunktionen von macOS nicht global ab.

</details>

Lieber den aktuellen Code ausführen? Siehe [Entwicklungs-Setup](../../CONTRIBUTING.md).

### 🚀 Erster Start

1. **Agent.** Wähle Codex, Hermes Agent oder OpenCode. Installiere den Agenten in SKAZ oder erlaube
   diesem Profil, ein bereits installiertes Programm zu nutzen. Melde dich in SKAZ an und prüfe, welches
   Abo oder welcher Schlüssel für jeden Anbieter gewählt ist. Es gelten Bedingungen, Limits und Kosten
   des Anbieters.
2. **Spracherkennung (optional).** Wenn du mit Audio arbeitest, füge einen Soniox-Schlüssel hinzu
   und erlaube das Senden von Audio an Soniox. Alternativ wählst du **Whisper on this computer**
   und lädst ein Sprachmodell (Größe vorher sichtbar, kein Schlüssel nötig). Textmaterialien
   brauchen keine Spracherkennung.
3. **Bibliothek.** Wähle, wo sie liegt; SKAZ schlägt einen Ordner in „Dokumente" vor.
4. **Mit einem Material beginnen.** Füge über **+ Material** eine Datei, einen Link oder Text hinzu.
   Frage im Chat und öffne **Wiki**, um Notizen und Begriffe zu erkunden. Mit **Record** nimmst
   du gesprochene Inhalte auf; den Ordner wählst du daneben.
5. **Gelerntes wieder aufgreifen.** Bitte um Karteikarten oder einen Test, speichere sie im Wiki
   und kehre zum Wiederholen oder für eine ausführlichere Erklärung zurück.

Alles lässt sich später unter **Settings** ändern.

**Settings → Defaults** steuert neue Chats und die Arbeit im Hintergrund. Explore nutzt den
Standardagenten und dessen zuletzt gewähltes Modell für Suchbegriffe und Neuheitsprüfungen. Lernen und
Gedächtnis können dieser Wahl folgen oder eigene Modelle nutzen. Prüfe die getrennten Einstellungen für
Wiki-Texte, Ablageentscheidungen und das Neuzeichnen von Diagrammen, bevor du Materialien teilst. Wird
eine gespeicherte Vorgabe nicht mehr unterstützt, wähle einen Ersatz, bevor davon abhängige Arbeit beginnt.

> [!IMPORTANT]
> Hol die Zustimmung ein, bevor du andere Menschen aufnimmst. Soniox, die Agenten und OpenRouter
> haben eigene Preise und Richtlinien; die MIT-Lizenz deckt deren Nutzung nicht ab.

## 🔒 Datenschutz und Daten

| Was | Wo es liegt / wohin es geht |
|---|---|
| Materialien und Wiki | Normale `.md`-Dateien im gewählten Bibliotheksordner. |
| Index, Chats, Einstellungen | Lokale Dateien im eigenen App-Ordner von SKAZ. |
| Live-Audio | Wird nicht als Archiv zum Abspielen aufbewahrt. Temporäres Audio kann zur Verarbeitung oder Wiederherstellung genutzt werden. |
| Spracherkennung | **Soniox:** Audio wird nach deiner Zustimmung gesendet, die du jederzeit zurücknehmen kannst. **Whisper auf diesem Computer:** Audio verlässt deinen Mac nie. |
| Agent | Deine Frage und die gelesenen Teile der Bibliothek gehen an den gewählten Agenten; dessen Aufbewahrungs- und Trainingsrichtlinien gelten. |
| Websuche | Nur die genehmigte Anfrage geht an den Suchdienst des auf der Karte genannten Agenten, nicht der gesamte Chatverlauf oder Bibliothekskontext. |
| Webseiten lesen | Lesen oder Importieren einer Seite kontaktiert deren Website. Der extrahierte Text kann an den gewählten Agenten gehen. Lesen allein speichert die Seite nicht als Bibliotheksmaterial. |
| Schlüssel | Eine verschlüsselte lokale Datei im App-Ordner von SKAZ, der Schlüssel liegt daneben. Die Dateiberechtigungen sind die Hauptgrenze – kein Schutz vor Prozessen, die unter deinem Benutzer laufen. |
| Aktivitätsprotokoll | Ohne Gesprächstext und Schlüssel. |
| Backend | Python, nur Loopback, bei jedem Start mit neuem Token. |

Text aus deinen Quellen ist Daten, nie eine Anweisung: Eine Passage, die sich an eine KI richtet,
bleibt außerhalb des Wikis, und SKAZ sagt dir Bescheid – mit der Möglichkeit, sie zurückzuholen.
**Lokale Speicherung heißt nicht Offline-Verarbeitung.** Schütze auch Exporte und Backups.
Einschränkungen und Meldeweg stehen in der [Sicherheitsrichtlinie](../../SECURITY.md).

## 🧩 Aufbau

Spracherkennung ist ein Eingabeweg. Materialien, Wiki, Antworten und Lernen nutzen dieselbe Bibliothek.

```text
Dateien / Text / Links / Sprache → Electron + React ↔ Python
                                                        ├─ Soniox | lokales Whisper (nur Sprache)
                                                        ├─ Materials/*.md + Wiki/*.md
                                                        └─ SKAZ-Werkzeuge ↔ gewählter Agent
                                                                                 ↓
                                                           Antworten · Verbindungen · Karten · Tests
```

| Schicht | Technik |
|---|---|
| Desktop | Electron |
| Oberfläche | React, TypeScript, CodeMirror |
| Lokales Backend | Python, FastAPI, ein SQLite-Index über den Markdown-Dateien |

## 🗺️ Wie es weitergeht

- [ ] Notarisierung der Releases durch Apple
- [ ] Bebilderte Antworten und Notizen aus PDF-Präsentationen
- [ ] Breitere Erprobung im Alltag

## 🤝 Mitmachen

[Contributing](../../CONTRIBUTING.md) beschreibt Setup, Tests und Pull Requests;
[Packaging](../PACKAGING.md) den Bau der Installationsprogramme. Kleine Korrekturen können direkt
als PR kommen – größere Änderungen bitte zuerst in einem Issue besprechen. Release Notes stehen in
[GitHub Releases](https://github.com/all0b0y/SKAZ/releases).

[Community-Regeln](../../CODE_OF_CONDUCT.md) · [Sicherheitsrichtlinie](../../SECURITY.md) · [MIT-Lizenz](../../LICENSE)

---

<div align="center">
<sub><i>Skaz</i> (сказ) ist ein russisches Wort für eine mündliche Erzählung. Früher AudioHelper.<br>
Copyright © 2026 all0b0y.</sub>
</div>
