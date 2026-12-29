<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/skaz-pond-dark.webp">
  <img src="../images/skaz-pond-light.webp" alt="SKAZ. Un personaje redondo asoma de un estanque con una mariposa en la cabeza; debajo nadan carpas." width="880">
</picture>

### Casi todo lo que guardas se hunde. Aquí nada.

SKAZ convierte la información en conocimiento que puedes seguir ampliando

[**Web**](https://all0b0y.github.io/SKAZ/) · [**Instalación**](#-instalación) · [**Agentes**](#-los-agentes-cuidan-el-estanque) · [**Funciones**](#-funciones) · [**Privacidad**](#-privacidad-y-datos) · [**Cómo funciona**](#-cómo-funciona) · [**Contribuir**](../../CONTRIBUTING.md)

[![Release](https://img.shields.io/github/v/release/all0b0y/SKAZ?include_prereleases&label=release&color=2c2e31)](https://github.com/all0b0y/SKAZ/releases/latest)
![macOS Apple Silicon](https://img.shields.io/badge/macOS-Apple_Silicon-111111)
![Alpha](https://img.shields.io/badge/status-alpha-orange)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](../../LICENSE)

[English](../../README.md) · [Русский](README.ru.md) · **Español** · [Deutsch](README.de.md) · [简体中文](README.zh-CN.md)

</div>

```bash
curl -fsSL https://raw.githubusercontent.com/all0b0y/SKAZ/main/install.sh | bash
```

<div align="center">

<a href="../images/skaz-film.mp4"><img src="../images/skaz-film.webp" alt="El vídeo de SKAZ: las notas caen en un estanque, se vuelven peces y regresan con la página de la que salieron" width="880"></a>

<sub><a href="../images/skaz-film.mp4">Ver el vídeo completo</a> · 55 s, con sonido, en inglés</sub>

</div>

---

SKAZ es una app para macOS que te ayuda a organizar información, comprenderla y volver a lo que
has aprendido. Reúne archivos, artículos, notas, vídeos o contenido hablado en una base de
conocimiento conectada. Haz preguntas con referencias a tus fuentes, aprende con tarjetas y
tests, repasa lo estudiado y amplía lo que sabes con nuevas fuentes.

Tus materiales y tu wiki se guardan como archivos Markdown en la carpeta que tú elijas.

> [!WARNING]
> **Alfa / acceso anticipado.** Habrá errores y cambios incompatibles, también en los datos
> guardados. Haz copias de seguridad de las exportaciones importantes. SKAZ está pensado para macOS
> en Apple Silicon; Windows, Linux y los Mac con Intel no están verificados. Por ahora la interfaz
> solo está en inglés.

## 💡 Por qué SKAZ

Guardar información no basta para comprenderla, recordarla o utilizarla. Una buena explicación
queda enterrada en un chat, las notas pierden su contexto y cuesta retomar un tema que antes
entendías.

SKAZ reúne fuentes, una wiki conectada, preguntas y estudio en un mismo lugar. Sigue una idea a
través de distintos materiales, trabaja una explicación, comprueba lo que has entendido y vuelve
a la fuente cuando necesites refrescarlo. Añade otra perspectiva sin empezar desde cero.

La IA puede equivocarse. Las citas ayudan a comprobar una respuesta; no garantizan que sea correcta.

## 🧭 De la información al conocimiento

### 1. Reúne

Empieza con un PDF, un artículo, un texto propio, un vídeo o un archivo de audio. También puedes
capturar contenido hablado en directo. Son distintas formas de alimentar la misma biblioteca,
no flujos separados.

### 2. Organiza y comprende

Convierte los materiales en apuntes y páginas de conceptos conectadas. Pide explicaciones,
compara ideas y sigue las citas hasta el pasaje, la página o el instante original. Las afirmaciones
apoyadas en fuentes, las conexiones deducidas por el agente y sus explicaciones se marcan por separado.

### 3. Aprende y repasa

Pide tarjetas o un test a partir de un material, una página de la wiki o un chat. Guarda barajas y
tests en la wiki, repasa las tarjetas guardadas con repetición espaciada FSRS y vuelve a los temas
difíciles. La idea es mantener el conocimiento a mano, no dejarlo en un documento que no abrirás
nunca más.

### 4. Amplía lo que sabes

Busca fuentes adicionales mediante una búsqueda web que tú apruebas. Elige qué resultados añadir
a la biblioteca, relaciónalos con tus materiales y sigue explorando. Los resultados web se mantienen
separados de las citas de tu propia biblioteca.

## 👀 Míralo en acción

### Pregunta, y sube con su fuente

Una nota al pie abre el pasaje citado junto a la respuesta, para que puedas comprobarlo y seguir leyendo.

<img src="../images/app-chat.webp" alt="Un chat de SKAZ: una respuesta sobre el olvido y, al lado, el pasaje de Ebbinghaus en el que se apoya" width="880">

### Mira qué se conecta

Cada carpeta es una isla y las páginas de un mismo tema están juntas. Elige una página para ver con qué ideas se encuentra.

<img src="../images/app-graph.webp" alt="El grafo de SKAZ: islas de Memoria, Sueño y Entrenamiento, con líneas desde la página elegida hasta las páginas enlazadas" width="880">

### Lo importante vuelve

Las tarjetas hechas con tus materiales regresan cuando toca repasarlas.

<img src="../images/app-study.webp" alt="La pantalla Study de SKAZ con tarjetas listas para repasar" width="880">

<sub>SKAZ 0.5.1 con una biblioteca de demostración preparada. Las notas, la respuesta y las tarjetas se escribieron para las imágenes.</sub>

## 🫧 Los agentes cuidan el estanque

En Explore vive un personaje redondo y negro. Cada tema que le das recibe un especialista con cara y memoria propias.

<table>
<tr>
<td align="center" width="25%"><img src="../images/agent-finds.png" alt="" width="120"><br><b>Encuentra artículos</b></td>
<td align="center" width="25%"><img src="../images/agent-checks.png" alt="" width="120"><br><b>Comprueba las citas</b></td>
<td align="center" width="25%"><img src="../images/agent-asks.png" alt="" width="120"><br><b>Te pregunta</b></td>
<td align="center" width="25%"><img src="../images/agent-tidies.png" alt="" width="120"><br><b>Ordena de noche</b></td>
</tr>
<tr>
<td valign="top">Busca por rondas en OpenAlex y arXiv, pone un artículo en primer lugar y explica por qué encaja.</td>
<td valign="top">Una afirmación tomada de una fuente necesita su cita, palabra por palabra. Sin cita no hay afirmación.</td>
<td valign="top">Si dos fuentes no coinciden, muestra ambas versiones y decides tú.</td>
<td valign="top">Une las repeticiones en las notas de un tema y cierra las preguntas que una nota posterior ya respondió. Se puede deshacer.</td>
</tr>
</table>

<img src="../images/app-explore.webp" alt="La pantalla Explore de SKAZ: el personaje, un campo para preguntar y artículos nuevos en dos temas" width="880">

## ✨ Funciones

| | |
|---|---|
| 📚 **Cualquier fuente** | PDF, documentos, archivos de texto y Markdown, audio y vídeo, artículos web (limpios), texto pegado de cualquier longitud y enlaces de vídeo de YouTube, VK Video, RuTube y Vimeo. Usa solo material que tengas permiso para procesar. |
| 🧠 **Una wiki viva** | Apuntes de cada fuente, una página por concepto para todas las carpetas y análisis guardados. Cada afirmación está marcada: cita de una fuente, conexión deducida por el agente o explicación del agente. Cuando las fuentes no coinciden, se muestran ambas versiones y decides tú. |
| 💬 **Chats con notas al pie** | Pregunta sobre toda la biblioteca o limita un chat a fuentes seleccionadas en **Search & sources**, con exclusiones para ese chat. Las notas abren el momento exacto de una grabación o la página de un documento. Señala una página, un material o un chat con **@**. |
| 🧱 **Respuestas estructuradas** | Comparaciones con columnas de ancho ajustable, líneas de tiempo, pasos, definiciones, tarjetas de conceptos, cifras clave y diagramas. Los enlaces a fuentes acompañan a los elementos que respaldan. Copia un bloque como Markdown o selecciona un elemento para preguntar sobre él. |
| 🃏 **Tarjetas y tests** | Pide tarjetas o un test sobre una página, un material o un chat. Cada respuesta correcta se apoya en una cita comprobada. Las tarjetas se repasan con repetición espaciada FSRS; las barajas y los tests se pueden guardar en la wiki. |
| 🌐 **Búsqueda web, con tu permiso** | Ves la consulta exacta antes de enviarla y eliges Allow once, Allow in this chat o Deny. Los resultados muestran las reglas de sitios vigentes; tú decides si añades una página a la biblioteca. El agente puede leer páginas públicas de resultados de búsqueda aprobados sin importarlas primero. Las páginas largas se leen en partes acotadas de la misma instantánea. **Add to library** es una acción aparte; leer no añade un material. |
| 🧪 **Search Beta** | Activa **Beta search features** en **Settings → Search** para usar **Only these sites** (una restricción) y **Prefer** (una preferencia). Está desactivado por defecto; al desactivarlo se pausan estas reglas para nuevas búsquedas, pero se conservan las listas. **Never** y los filtros de fuentes de la biblioteca siguen activos. |
| 🤖 **Tu agente** | Elige **Codex**, **Hermes Agent** u **OpenCode** en la app de escritorio. Inicia sesión por separado en cada agente o asigna una clave de proveedor. Elige un modelo por chat y marca tus favoritos. Los agentes leen la biblioteca con las herramientas de SKAZ y preguntan antes de editar páginas de la wiki; puedes deshacer esos cambios. Las pequeñas decisiones de clasificación pueden ir a un modelo local o a OpenRouter. |
| 🎙️ **Grabación en vivo** | Micrófono y, si quieres, el sonido del Mac (Zoom, vídeos; requiere macOS 14.2+ y permiso del sistema). Reconocimiento con **Soniox** (en la nube y en streaming, separación de hablantes, traducción) o **Whisper en este ordenador** (funciona sin conexión). SKAZ nunca cambia de servicio sin avisar. Una revisión opcional encuentra posibles errores de reconocimiento, corrige los seguros y solo resalta los dudosos. Toda corrección se puede deshacer. |
| 🗂️ **Conserva el acceso a lo que sabes** | Tus materiales y tu wiki son una carpeta de archivos `.md`. Ábrela en **Obsidian** o exporta a Markdown con notas al pie que remiten a las fuentes. Tus propias ediciones de la wiki están protegidas frente al agente. |
| 🔄 **Actualizaciones** | SKAZ consulta las versiones de GitHub al iniciar y una vez al día e instala una actualización verificada desde **Settings → About**. |
| 🎨 **Apariencia** | Elige base clara u oscura, acento, densidad, movimiento y sonidos opcionales de la interfaz en **Settings → Appearance**. Los preajustes dan un punto de partida; los controles siguen siendo independientes. |

## 📦 Instalación

Pega esto en Terminal (Apple Silicon, macOS 14 o posterior):

```bash
curl -fsSL https://raw.githubusercontent.com/all0b0y/SKAZ/main/install.sh | bash
```

El [script](../../install.sh) descarga la última versión, comprueba su suma SHA-256 y la firma de
SKAZ, instala SKAZ en Aplicaciones y lo abre. Ejecuta el mismo comando para actualizar: tu
biblioteca y tus ajustes se quedan donde están. SKAZ aún no está notarizado por Apple; la app
instalada así se abre sin el aviso «Apple no ha podido verificar…».

<details>
<summary><b>Instalar desde el DMG o el PKG</b></summary>
<br>

Descarga `SKAZ-<version>-arm64.dmg` (o el instalador `.pkg`) desde
[GitHub Releases](https://github.com/all0b0y/SKAZ/releases/latest), ábrelo y arrastra SKAZ a
Aplicaciones. En el primer arranque macOS dirá que no puede verificar SKAZ: pulsa **OK**, no
«Trasladar a la papelera». Después abre **Ajustes del Sistema → Privacidad y seguridad** y pulsa
**Abrir igualmente** junto al mensaje sobre SKAZ. Hace falta una vez por cada versión descargada.
No desactives las protecciones de macOS de forma global.

</details>

¿Prefieres ejecutar el código actual? Consulta la [configuración de desarrollo](../../CONTRIBUTING.md).

### 🚀 Primer arranque

1. **Agente.** Elige Codex, Hermes Agent u OpenCode. Instala el agente en SKAZ o permite que este
   perfil use un programa ya instalado. Inicia sesión dentro de SKAZ y comprueba qué suscripción o clave
   está elegida para cada proveedor. Se aplican las condiciones, límites y cargos del proveedor.
2. **Voz (opcional).** Si trabajas con audio, añade una clave de Soniox y permite enviar audio a
   Soniox, o elige **Whisper on this computer** y descarga un modelo de voz (se muestra su tamaño
   antes; no hace falta clave). Los materiales de texto no necesitan reconocimiento de voz.
3. **Biblioteca.** Elige dónde se guarda; SKAZ sugiere una carpeta en Documentos.
4. **Empieza con un material.** Usa **+ Material** para añadir un archivo, un enlace o texto.
   Pregunta en el chat y abre **Wiki** para explorar sus apuntes y conceptos. Usa **Record**
   cuando quieras capturar voz; la carpeta se elige al lado.
5. **Vuelve a lo aprendido.** Pide tarjetas o un test, guárdalos en la wiki y vuelve para repasar
   o profundizar en una explicación.

Todo se puede cambiar después en **Settings**.

**Settings → Defaults** controla los chats nuevos y el trabajo en segundo plano. Explore usa el agente
predeterminado y su último modelo elegido para los términos de búsqueda y las comprobaciones de novedad.
El estudio y la memoria pueden seguir esa elección o usar sus propios modelos. Revisa las opciones de
escritura de la wiki, clasificación y redibujado de diagramas antes de compartir materiales. Si una opción
guardada ya no es compatible, elige otra antes de empezar un trabajo que dependa de ella.

> [!IMPORTANT]
> Pide consentimiento antes de grabar a otras personas. Soniox, los agentes y OpenRouter tienen
> sus propios precios y políticas; la licencia MIT no cubre su uso.

## 🔒 Privacidad y datos

| Qué | Dónde se guarda / adónde va |
|---|---|
| Materiales y wiki | Archivos `.md` normales en la carpeta de biblioteca que elegiste. |
| Índice, chats, ajustes | Archivos locales en la carpeta propia de la app SKAZ. |
| Audio en vivo | No se guarda como archivo para reproducirlo. Puede usarse audio temporal para procesar o recuperar. |
| Reconocimiento de voz | **Soniox:** el audio se envía tras tu consentimiento, que puedes retirar en cualquier momento. **Whisper en este ordenador:** el audio no sale de tu Mac. |
| Agente | Tu pregunta y las partes de la biblioteca que lee van al agente que elegiste; se aplican sus políticas de conservación y entrenamiento. |
| Búsqueda web | Solo la consulta aprobada va al servicio de búsqueda del agente indicado en la tarjeta, no todo el historial del chat ni el contexto de la biblioteca. |
| Lectura de páginas web | Leer o importar una página contacta con ese sitio web. El texto extraído puede enviarse al agente elegido. Leer no guarda la página como material de la biblioteca. |
| Claves | Un archivo local cifrado en la carpeta de la app SKAZ, con su clave de cifrado al lado. Los permisos de archivo son la barrera principal, no una protección frente a procesos que se ejecutan con tu usuario. |
| Registro de actividad | Sin texto de las conversaciones ni claves. |
| Backend | Python, solo loopback, con un token nuevo en cada arranque. |

El texto de tus fuentes son datos, nunca instrucciones: un fragmento dirigido a una IA se excluye
de la wiki y SKAZ te avisa, con la opción de recuperarlo.
**Guardar en local no significa procesar sin conexión.** Protege también exportaciones y copias.
Consulta la [política de seguridad](../../SECURITY.md) para limitaciones y el canal de avisos.

## 🧩 Cómo funciona

El reconocimiento de voz es una vía de entrada. Materiales, wiki, respuestas y estudio comparten la misma biblioteca.

```text
Archivos / texto / enlaces / voz → Electron + React ↔ Python
                                                       ├─ Soniox | Whisper local (solo voz)
                                                       ├─ Materials/*.md + Wiki/*.md
                                                       └─ herramientas SKAZ ↔ tu agente
                                                                                ↓
                                                          Respuestas · conexiones · tarjetas · tests
```

| Capa | Tecnología |
|---|---|
| Escritorio | Electron |
| Interfaz | React, TypeScript, CodeMirror |
| Backend local | Python, FastAPI, un índice SQLite sobre los archivos Markdown |

## 🗺️ Próximos pasos

- [ ] Notarización de Apple para las versiones
- [ ] Respuestas y apuntes ilustrados a partir de presentaciones PDF
- [ ] Validación más amplia en condiciones reales

## 🤝 Contribuir

[Contributing](../../CONTRIBUTING.md) explica la configuración, las pruebas y los pull requests;
[Packaging](../PACKAGING.md), cómo construir los instaladores. Los arreglos pequeños pueden ir
directamente en un PR; los cambios grandes, coméntalos antes en un issue. Las notas de versión
están en [GitHub Releases](https://github.com/all0b0y/SKAZ/releases).

[Normas de la comunidad](../../CODE_OF_CONDUCT.md) · [Política de seguridad](../../SECURITY.md) · [Licencia MIT](../../LICENSE)

---

<div align="center">
<sub><i>Skaz</i> (сказ) es una palabra rusa para un relato oral. Antes AudioHelper.<br>
Copyright © 2026 all0b0y.</sub>
</div>
