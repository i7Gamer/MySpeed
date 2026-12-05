[![Contributors][contributors-shield]][contributors-url]
[![Forks][forks-shield]][forks-url]
[![Stargazers][stars-shield]][stars-url]
[![Issues][issues-shield]][issues-url]
[![MIT License][license-shield]][license-url]
[![Release][release-shield]][release-url]

<br />
<div align="center">
  <a href="https://github.com/i7Gamer/MySpeed">
    <img src="https://i.imgur.com/aCmA6rH.png" alt="Logo" width="80" height="80">
  </a>
  <h3>MySpeed <a href="README.de.md">🇩🇪</a> <a href="README.md">🇺🇸</a></h3>
</div>


## 🤔 Was ist MySpeed?

MySpeed ist eine Speedtest-Analyse-Software, welche die Geschwindigkeit deines Internets über einen frei konfigurierbaren Zeitraum speichert.

### ⭐ Features

- 📊 MySpeed generiert übersichtliche Statistiken über Geschwindigkeit, Ping und mehr
- ⏰ MySpeed automatisiert Speedtests und lässt dich mithilfe von Cron-Expressions die Zeit zwischen den Tests festlegen
- 🗄️ Füge mehrere Server direkt zu einer MySpeed-Instanz hinzu
- 🩺 Es lassen sich Healthchecks konfigurieren, welche dich bei Fehlern oder Ausfällen über E-Mail, Signal, WhatsApp oder Telegram benachrichtigen können
- 📆 Testergebnisse lassen sich beliebig lange speichern - die Aufbewahrungsdauer ist frei konfigurierbar
- 🔥 Unterstützung für Prometheus und Grafana
- 🗳️ Wähle zwischen Ookla, LibreSpeed, Cloudflare sowie deinem eigenen iperf3- (TCP/UDP) oder OpenSpeedTest-Server (HTTP/HTTPS)
- 🎯 Miss mehrere Ziele in einem Durchlauf - das Internet und dein eigenes LAN nebeneinander
- 📉 Lass dich benachrichtigen, wenn ein Ziel unter das fällt, was es sonst liefert - gemessen am eigenen gleitenden Median
- 🛰️ Verfolge bei fehlgeschlagenen oder langsamen Tests die Route zum Testserver und untersuche die Antworten der einzelnen Hops
- 🔑 Starte Tests per Skript oder Home Assistant mit einem widerrufbaren API-Token statt dem Passwort
- 🔀 Verfolge Änderungen deiner externen IP-Adresse oder deines Internetanbieters und lass dich darüber benachrichtigen

### ⬇️ Installation

Die nativen Builds binden den Speedtest an deine echte Netzwerkkarte. Docker tut das nur
mit Host-Networking auf einem Linux-Host - überall sonst misst es den Weg durch den
Netzwerk-Stack von Docker statt deine Leitung.

#### 🐧 Linux (Binary)

Lade eine Linux-Binary von der [Releases-Seite](https://github.com/i7Gamer/MySpeed/releases/latest) herunter:

- `MySpeed-linux-x64` - x64-Kompatibilitätsalias mit Standardnamen
- `MySpeed-linux-x64-baseline` - x64-Kompatibilitätsalias mit Baseline-Namen
- `MySpeed-linux-arm64` - aarch64

Bei Builds mit Bun 1.4.4 unterstützen beide x64-Namen Nehalem/SSE4.2; schnellere
AVX/AVX2/AVX-512-Pfade werden zur Laufzeit ausgewählt. Beide Namen bleiben für bestehende
Downloads und Installer erhalten. Ohne `avx2`-Flag in `/proc/cpuinfo` wählt das
Installationsskript weiterhin den Baseline-Namen.

Für einen Systemdienst lädst du `install.sh` aus dem neuesten MySpeed-Release
auf GitHub **ohne Root-Rechte** in ein privates Verzeichnis:

```bash
installer_dir=$(mktemp -d) &&
  cd "$installer_dir" &&
  curl -fsSL -o install.sh.download https://github.com/i7Gamer/MySpeed/releases/latest/download/install.sh &&
  mv install.sh.download install.sh
```

Sieh dir nach dem erfolgreichen Download das gespeicherte Skript an. Wenn du
dem GitHub-Release vertraust, starte die Standardinstallation in diesem Verzeichnis:

```bash
sudo bash ./install.sh
```

Das Skript prüft die ausgewählte Binärdatei gegen `SHA256SUMS` aus dem Release.
Prüfsummen aus demselben Release erkennen Übertragungsfehler, sind aber kein
unabhängiger Herkunftsnachweis.

**Optional: Skript und Binärdatei unabhängig prüfen.** Wenn du für genau das
heruntergeladene Skript und die Release-Binärdatei für deine CPU unabhängig
authentifizierte SHA-256-Werte hast, verwende statt des obigen `sudo`-Befehls
den folgenden Aufruf. Den Skriptwert kannst du auch aus der exakten Datei
eines bereits authentifizierten Quellstands berechnen. Das Skript muss
`--binary-sha256` unterstützen. Setze `INSTALLER_SHA256` und `BINARY_SHA256`
auf die vertrauenswürdigen Werte und führe den Befehl im selben Verzeichnis aus:

```bash
if [[ ${INSTALLER_SHA256:-} =~ ^[0-9A-Fa-f]{64}$ &&
      ${BINARY_SHA256:-} =~ ^[0-9A-Fa-f]{64}$ ]]; then
  printf '%s  install.sh\n' "${INSTALLER_SHA256,,}" | sha256sum --check --strict - &&
    sudo bash ./install.sh --binary-sha256 "$BINARY_SHA256"
else
  printf '%s\n' 'Beide unabhängig geprüften SHA-256-Werte setzen (je 64 Hex-Zeichen).' >&2
  false
fi
```

Das Skript fragt beim Ausführen erneut das neueste Release ab. Stimmt der
SHA-256-Wert nicht überein, prüfe, ob inzwischen ein neues Release erschienen
ist, und besorge einen unabhängig geprüften Wert für die ausgewählte Binärdatei.
Das Skript prüft den Wert, bevor es die Binärdatei ausführbar macht oder
installiert. Es kann aber zuvor das Installationsverzeichnis vorbereiten und
Voraussetzungen mit `apt-get` installieren. Die Prüfung gegen `SHA256SUMS` bleibt
bestehen. `--allow-unverified` ist kein Ersatz für eine unabhängige Prüfung.

Wenn du eine unabhängige Prüfung brauchst, aber nicht beide Dateien
authentifizieren kannst, führe das heruntergeladene Skript nicht mit Root-Rechten
aus. Verwende stattdessen einen unabhängig authentifizierten Quellstand. Führe darin als normaler Benutzer
`bun install --frozen-lockfile` sowohl im Wurzelverzeichnis als auch in `client/`
aus und baue und starte MySpeed mit den Schritten weiter unten. Unter Linux
x86-64 kannst du stattdessen `bun run build:binary:baseline` ausführen und die
erzeugte Binärdatei direkt verwenden. `install.sh` ist nicht dafür gedacht:
Es lädt eine Release-Binärdatei, statt deinen lokalen Build zu installieren.

`chooser.sh` ist ein Offline-Menü. Es zeigt nur Anleitungen an und lädt oder
installiert nichts.

Eine Linux-Binary selbst zu bauen (`bun run build:binary:baseline`) muss *auf* Linux
geschehen - ein Container reicht. Wird von macOS oder Windows aus kompiliert, landen die
nativen Module des Host-Systems (z. B. `@resvg/resvg-js`) in der Binary; sie startet dann
zwar, scheitert aber zur Laufzeit. Die eigenständige Kompilierung ist nur mit Bun
**genau 1.4.4** qualifiziert und lehnt jede andere Bun-Version ab; für den Betrieb aus dem
Quellcode gilt weiterhin die unten angegebene Mindestversion.

#### 🪟 Windows

Lade von der [Releases-Seite](https://github.com/i7Gamer/MySpeed/releases/latest) herunter:

- `MySpeed-windows-x64.exe` - x64-Kompatibilitätsalias mit Standardnamen
- `MySpeed-windows-x64-baseline.exe` - x64-Kompatibilitätsalias mit Baseline-Namen
- `MySpeed-installer.msi` und `MySpeed-installer-baseline.msi` - dieselben beiden als
  Installer, der MySpeed als Windows-Dienst einrichtet

Bei Builds mit Bun 1.4.4 unterstützen beide x64-Namen Nehalem/SSE4.2; schnellere
AVX/AVX2/AVX-512-Pfade werden zur Laufzeit ausgewählt. Die Standard- und Baseline-Namen
bleiben als Download-/MSI-Kompatibilitätsaliase erhalten. Für unterstützte x64-Hardware
kannst du daher jede der beiden Exe- oder MSI-Varianten verwenden.

Die beiden Installer sind ein Produkt: Den jeweils anderen auszuführen wechselt den Build
und behält deine Datenbank.

Die Exe legt ihre Daten im Ordner `data` neben dem Verzeichnis ab, aus dem du sie startest
- starte sie also aus dem Ordner, in dem die Daten liegen sollen. Das MSI installiert nach
`C:\Program Files\MySpeed` und legt die Daten stattdessen unter `C:\ProgramData\MySpeed` ab.

#### 🐳 Docker

Installiere zuerst Docker Engine und das Compose-Plugin aus einer
vertrauenswürdigen Quelle. Das MySpeed-Docker-Setup installiert Docker nicht.

```bash
docker run -d -p 5216:5216 -v myspeed:/myspeed/data --restart=unless-stopped --name MySpeed i7gamer/myspeed
```

Oder mit Compose:

```yaml
services:
  myspeed:
    image: i7gamer/myspeed
    container_name: MySpeed
    restart: unless-stopped
    ports:
      - "5216:5216"
    volumes:
      - myspeed:/myspeed/data

volumes:
  myspeed:
```

##### ⚡ Die volle Leitungsgeschwindigkeit messen

Auf einem Linux-Host `--network host` ergänzen (Compose: `network_mode: host`) und
das Port-Mapping weglassen:

```bash
docker run -d --network host -v myspeed:/myspeed/data --restart=unless-stopped --name MySpeed i7gamer/myspeed
```

MySpeed bindet den Speedtest an ein bestimmtes Netzwerk-Interface. Im Standard-
Bridge-Netzwerk sieht ein Container nur sein eigenes `eth0`, sodass jeder Test durch
das NAT von Docker läuft und diesen Weg misst statt deiner Leitung - je schneller die
Verbindung, desto mehr kostet das. Mit Host-Networking bindet MySpeed an die echte
Netzwerkkarte, und die Interface-Auswahl in den Einstellungen zeigt die tatsächlich
vorhandenen Interfaces.

MySpeed lauscht weiterhin auf Port 5216, jetzt direkt auf dem Host. Unter Docker
Desktop für Windows und macOS bringt das nichts, dort läuft der Verkehr ohnehin durch
eine VM.

Die Routenverfolgung wird unter *Optimale Werte* eingeschaltet und verwendet das Werkzeug des Betriebssystems: `tracert` unter Windows und `traceroute` unter macOS und Linux. Das Docker-Image enthält stattdessen `tracepath`, weil `traceroute` einen Raw Socket benötigt und der Container ohne Root-Rechte läuft. Auf einer nativen Linux-Installation wird auch `tracepath` verwendet, wenn `traceroute` nicht verfügbar ist. Einzelne fehlende Antworten beweisen keinen Ausfall: Ein Router kann die Probes auch absichtlich verwerfen.

#### 🔧 Aus dem Quellcode

<details>
<summary><strong>Selbst bauen und starten</strong> - die Binaries oben sind genau das, nur schon gebaut</summary>

Benötigt [Bun](https://bun.sh) **1.4.4 oder neuer**. Aktualisiere Bun vor der
Installation der Abhängigkeiten; das Quellcode-ZIP enthält keine Laufzeitumgebung.
Für Node-basierte Entwicklung und Tests wird Node.js **22.19.0 oder neuer** benötigt.

```bash
git clone https://github.com/i7Gamer/MySpeed.git
cd MySpeed
bun install
cd client && bun install && cd ..
bun run build
node scripts/move-client-build.js
bun run server/index.js
```

Der Client hat eigene Abhängigkeiten, und der Server liefert die Oberfläche aus `build/` im Wurzelverzeichnis aus - dorthin verschiebt sie der vorletzte Schritt.

MySpeed ist danach unter **http://localhost:5216** erreichbar.

</details>

### 🔐 MySpeed im Internet betreiben

Im heimischen Netz kann MySpeed ohne weitere Schritte laufen. Für eine öffentlich
erreichbare Adresse sind ein paar bewusste Entscheidungen nötig.

<details>
<summary><strong>Zur Anleitung</strong> - erster Start, Passwort zurücksetzen, Reverse Proxy, Umgebungsvariablen und was geschützt ist</summary>

#### Erster Start

Eine frische Installation hat kein Passwort. Anfragen von anderen Rechnern werden
abgelehnt, bis eines gesetzt ist – deshalb gibt MySpeed beim Start ein einmaliges
**Setup-Token** aus:

```
  Setup token: 5f3c1e...
```

Gib es ein, wenn die Oberfläche nach dem Passwort fragt, und lege anschließend im
Menü ein richtiges Passwort fest. Bei jedem Neustart wird ein neues Token erzeugt;
gespeichert wird es nie. In einem vertrauenswürdigen Netz lässt sich das mit
`ALLOW_NO_PASSWORD=true` überspringen – bei einer öffentlichen Adresse nicht.

Anfragen vom Rechner selbst kommen ohne Token durch. Ein Reverse-Proxy auf demselben Rechner zählt als „der Rechner selbst“, solange er sich nicht als Proxy zu erkennen gibt – deshalb die `proxy_set_header`-Zeilen aus dem nginx-Beispiel unten beibehalten oder `TRUST_PROXY` setzen: Ein nginx-`proxy_pass` ohne diese Zeilen lässt jeden Besucher einer Instanz ohne Passwort lokal erscheinen. Ein gesetztes Passwort schließt das unabhängig vom Proxy.

Hinter Authelia, Authentik oder einem anderen Forward-Auth-Proxy lässt sich die
Anmeldung ganz an den Proxy abgeben: `TRUSTED_AUTH_HEADER` und
`TRUSTED_AUTH_PROXIES` aus der Tabelle unten setzen, und die Passwortabfrage
erscheint nie.

#### Wenn das Passwort nicht mehr funktioniert

Das Setup-Token gilt nur für eine Instanz *ohne* Passwort und hilft deshalb nicht
weiter, sobald eines gesetzt ist – ebenso wenig wie der lokale Zugriff oder
`ALLOW_NO_PASSWORD`. Ein gesetztes, aber unbekanntes Passwort wird über die
Kommandozeile gelöscht:

```bash
MySpeed --reset-password
```

Das Docker-Image enthält die Laufzeitumgebung und den Servercode, aber keine
kompilierte Binärdatei – dort wird deshalb der Einstiegspunkt direkt ausgeführt:

```bash
docker exec -u bun <container> bun server/index.js --reset-password
```

Der Befehl muss im selben Verzeichnis laufen wie der Server – er löst
`data/storage.db` relativ zum Arbeitsverzeichnis auf und sagt es, wenn er dort
keine Konfiguration findet. Im Container ist das bereits das richtige.

Danach ist die Instanz wieder im oben beschriebenen Zustand des ersten Starts:
offen für den Rechner, auf dem sie läuft, und für alle anderen mit Setup-Token,
das sie bei der nächsten abgelehnten Anfrage ins Log schreibt. Ein Neustart ist
nicht nötig; lege im Menü ein neues Passwort fest. Mit passender Server- und
CLI-Version beendet das Zurücksetzen bestehende Browsersitzungen bei der nächsten
authentifizierten Anfrage, auch wenn kein Passwort gesetzt war. Läuft noch eine
ältere Version von Server oder CLI, starte den Server neu, um diese Sitzungen
zu beenden.

Der Befehl sagt im Klartext, was passiert ist, und liefert einen Exit-Code für
den Fall, dass etwas anderes mitliest:

| Code | Bedeutung | Was zu tun ist |
| --- | --- | --- |
| `0` | Das Passwort wurde gelöscht, oder es war keines gesetzt. | Im Interface ein neues festlegen. |
| `111` | Die Datenbank ließ sich überhaupt nicht öffnen. | Prüfen, ob das Datenverzeichnis existiert und für den Benutzer des Servers beschreibbar ist. |
| `113` | Die Datenbank wurde geöffnet und enthält keine MySpeed-Konfiguration. | Es wurde nichts geändert. Die Daten liegen woanders – den Befehl im Verzeichnis des Servers ausführen. |
| `114` | Die Konfiguration ist da, der Schreibvorgang ging nicht durch. | **Das Passwort ist unverändert, der Zugang bleibt gesperrt.** Der Pfad stimmt; prüfen, ob die Datenbank von einem anderen Prozess gesperrt und das Verzeichnis beschreibbar ist. |

#### Einen Test von außen starten

Ein Skript, ein Router-Hook oder Home Assistant kann einen Test starten, ohne das Admin-Passwort zu kennen. Erstelle unter *Einstellungen → API-Tokens* ein Token. Es wird nur einmal angezeigt und als Bearer-Header übermittelt:

```bash
curl -X POST -H "Authorization: Bearer msp_..." https://myspeed.example.org/api/speedtests/run
```

Das Token darf einen Test starten und dessen Fortschritt über `GET /api/speedtests/status/live` abfragen. Andere Zugriffe erlaubt es nicht. Im selben Dialog lässt es sich widerrufen. Für Home Assistant genügt ein `rest_command`:

```yaml
rest_command:
  myspeed_test:
    url: https://myspeed.example.org/api/speedtests/run
    method: POST
    headers:
      Authorization: "Bearer msp_..."
```

API-Tokens werden nur mit exportiert, wenn der Konfigurationsexport die Zugangsdaten enthält. Ein bereinigter Export lässt sie aus; beim Wiederherstellen eines solchen Exports bleiben vorhandene Tokens erhalten.

#### iperf3-Ziele

Lege ein iperf3-Ziel mit dem Host und optionalen Port eines eigenen Servers an
(Standardport `5201`). MySpeed lädt den festgelegten iperf3-Build beim ersten
Einsatz herunter. TCP-Tests laufen standardmäßig 10 Sekunden mit vier parallelen
Streams; im Ziel-Editor lassen sich 5–60 Sekunden und 1–32 Streams einstellen.
UDP muss ausdrücklich aktiviert werden, benötigt eine Bitrate von 1–10.000 Mbit/s
und liefert Jitter sowie Paketverlust. Da iperf3 keine Latenz misst, ermittelt
MySpeed sie separat.

#### OpenSpeedTest-Ziele

Lege ein OpenSpeedTest-Ziel mit der HTTP- oder HTTPS-Basis-URL deines Servers an. Vertrauenswürdiges HTTPS funktioniert ohne zusätzliche Konfiguration. MySpeed lädt den MIT-lizenzierten [ost-cli v0.1.1](https://github.com/ajthom90/ost-cli/releases/tag/v0.1.1) beim ersten Test herunter und prüft die festgelegte Archiv-Prüfsumme. Unterstützt werden Windows und Linux auf x64/ARM64 sowie macOS auf x64/ARM64. Jede Übertragungsphase dauert 15 Sekunden.

Der erweiterte Ziel-Editor bietet eine ausdrückliche Ausnahme von der Zertifikatsprüfung für einen vertrauenswürdigen Server mit ungültigem oder selbstsigniertem Zertifikat. Sie ist standardmäßig deaktiviert und übergibt die ost-cli-Option `--insecure`; damit wird die Prüfung deaktiviert, statt ein Zertifikat fest zu binden, und die Ausnahme gilt auch für Weiterleitungen. Wird der Endpunkt oder Anbieter geändert, wird die Ausnahme gelöscht, sofern ein Betreiber sie nicht ausdrücklich erneut bestätigt. Der Einrichtungsassistent erstellt immer die strikte Voreinstellung; falls die Ausnahme wirklich erforderlich ist, bearbeite das Ziel nach der Einrichtung.

ost-cli liefert nur ein abschließendes JSON-Ergebnis und keinen laufenden Fortschritt. Während der Ausführung zeigt MySpeed deshalb einen animierten unbestimmten Zustand und die vergangene Zeit, aber keinen vorgetäuschten Prozentwert.

OpenSpeedTest folgt der Routingtabelle des Betriebssystems: Die CLI kann sich nicht an die in MySpeed ausgewählte Netzwerkschnittstelle binden. Die Messung kann daher eine andere Verbindung betreffen. Konfiguriere nur Server, denen der Administrator vertraut. MySpeed lehnt direkt angegebene Metadaten- und Link-Local-Adressen ab, begrenzt damit aber nicht die DNS-Auflösung, Proxy-Nutzung oder Weiterleitungen der externen CLI. Ein Hostname oder eine Weiterleitung kann solche Ziele weiterhin erreichen.

Leser ohne Verwaltungsrechte erhalten bei OpenSpeedTest-, iperf3- und LibreSpeed-Tests eine allgemeine Fehlermeldung, da CLI-Diagnosen private Serveradressen oder Zugangsdaten enthalten können. Auch Details zu einer Ratenbegrenzung werden dabei verborgen; angemeldete Betreiber und gespeicherte Ergebnisse behalten die ursprüngliche Diagnose.

#### Verbindungsänderungen

Tests mit Ookla, LibreSpeed und Cloudflare speichern die externe IP-Adresse, die der jeweilige Anbieter sieht. Ookla und LibreSpeed liefern außerdem den Namen des Internetanbieters. Ändert sich einer dieser Werte, erscheint der Wechsel unter *Einstellungen → Verbindungsänderungen*. Discord, Telegram, E-Mail, Gotify, ntfy, Pushover und Webhooks können darüber benachrichtigen; der Webhook sendet das Ereignis `IP_CHANGED`.

Jedes Ziel wird nur mit seinen eigenen früheren Tests verglichen. IPv4 und IPv6 werden getrennt verfolgt; ein Wechsel zwischen den Adressfamilien zählt nicht als neue Adresse. Der Anbietername wird nur mit Angaben desselben Testanbieters verglichen. Mehrere Ziele auf derselben Leitung können deshalb denselben Wechsel jeweils protokollieren und melden. Die Vorlage kann `%ip%`, `%previousIp%`, `%isp%`, `%previousIsp%` und `%connectionChanges%` verwenden; Letzteres beschreibt nur die tatsächlich geänderten Werte.

Das Protokoll liegt getrennt von den Testergebnissen und wird durch deren Aufbewahrungsfrist ebenfalls gekürzt. Das Löschen des Verlaufs oder ein Zurücksetzen auf Werkseinstellungen löscht es mit. Es ist nicht Teil des Konfigurationsexports.

#### Ausfälle

Zusätzlich zur Meldung einzelner fehlgeschlagener Tests bieten die Benachrichtigungsdienste einen Schalter für Ausfälle und Wiederherstellungen. Standardmäßig erfolgt eine Ausfallmeldung nach zwei fehlgeschlagenen Tests in Folge; die Anzahl ist einstellbar. Gemeldet wird genau der Fehler, der diese Anzahl erreicht, und anschließend der erste erfolgreiche Test nach einer mindestens so langen Fehlerfolge. Bei einer Grenze von drei löst eine Folge von zwei Fehlern daher keine dieser Meldungen aus.

Wird die Funktion erst während eines Ausfalls eingeschaltet, kann nur noch die Wiederherstellung gemeldet werden. Die Fehlerfolge wird aus den gespeicherten Tests ermittelt, sodass ein Neustart keine zweite Ausfallmeldung verursacht. Webhooks senden `OUTAGE_STARTED` und `CONNECTION_RESTORED`. Vorlagen können `%failuresInRow%`, `%downSince%`, `%downtimeMinutes%` und `%outageSummary%` verwenden; die Zusammenfassung nennt die Anzahl und den Beginn nach der Zeitzone der Instanz. Ziele mit ausgeschalteter Alarmierung bleiben auch hierbei stumm.

#### Ein Status-Badge

`GET /api/badge` liefert ein kleines SVG im Stil von shields.io für eine README oder Statusseite. Rechts steht die letzte Messung des Hauptziels, etwa `↓ 250 ↑ 40 Mbps · 12 ms`, oder bei einem fehlgeschlagenen neuesten Test ein rotes `down`. `?metric=download`, `upload` oder `ping` zeigt einen einzelnen Messwert; `?label=Home%20line` ersetzt die Beschriftung.

Es gelten dieselben Zugriffsregeln wie für das Vorschaubild: Zugelassene Leser sehen die Messwerte, andere erhalten ein graues `private`-Badge statt einer JSON-Fehlermeldung. Auch bei einer passwortlosen Instanz gelten die oben beschriebenen Setup-Regeln für entfernte Zugriffe. Die Antwort darf fünf Minuten zwischengespeichert werden.

```markdown
![MySpeed](https://myspeed.example.org/api/badge?label=Home%20line)
```

#### Einen Reverse Proxy davorsetzen

Das ist der unterstützte Weg. Der Proxy übernimmt TLS und idealerweise auch die
Authentifizierung, bevor MySpeed überhaupt erreicht wird:

```nginx
server {
    listen 443 ssl;
    server_name speed.example.com;

    ssl_certificate     /etc/letsencrypt/live/speed.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/speed.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:5216;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Anschließend muss MySpeed vom Proxy wissen, sonst sieht es alle Clients unter
derselben Adresse und ein einzelner Angreifer sperrt alle anderen aus:

```bash
docker run -d -p 127.0.0.1:5216:5216 -e TRUST_PROXY=1 \
  -v myspeed:/myspeed/data --restart=unless-stopped --name MySpeed i7gamer/myspeed
```

Die Bindung des Ports an `127.0.0.1` sorgt dafür, dass der Container ausschließlich
über den Proxy erreichbar ist.

#### Umgebungsvariablen

Die vollständige Liste, die der Server liest - auch die hier nicht gezeigten Datenbank- und Vorschau-Variablen - steht mit Standardwerten und je einer Zeile Zweck in [`.env.example`](.env.example) im Wurzelverzeichnis.

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `TRUST_PROXY` | nicht gesetzt | Anzahl vorgelagerter Proxys (`1`) oder ein Preset wie `loopback`. Hinter einem Reverse Proxy nötig, damit die Ratenbegrenzung echte Client-Adressen sieht. `true` wird als `1` gelesen: Express würde die Adresse sonst einem Header entnehmen, den der Aufrufer selbst schreibt. |
| `BASE_PATH` | nicht gesetzt | Die gesamte Anwendung aus einem Unterverzeichnis ausliefern - `/internet_speed` - bei einem Proxy, der anhand eines Pfad-Präfixes routet, ohne es zu entfernen. Den Präfix ermittelt der Client selbst, mehr ist nicht einzustellen. |
| `ALLOW_NO_PASSWORD` | `false` | Eine Instanz ohne Passwort für alle erreichbar machen. Nur im lokalen Netz. |
| `TRUSTED_AUTH_HEADER` | nicht gesetzt | Die Anmeldung eines Reverse Proxys akzeptieren statt nach dem Passwort zu fragen: Anfragen mit diesem Header – `Remote-User` bei Authelia und Authentik – gelten als Betreiber. Wirkt nur zusammen mit `TRUSTED_AUTH_PROXIES`, und der Proxy muss den Header aus eingehenden Anfragen entfernen, was Forward-Auth-Middlewares standardmäßig tun. |
| `TRUSTED_AUTH_PROXIES` | nicht gesetzt | Die einzigen Adressen, die diesen Header behaupten dürfen: kommagetrennte Adressen und Subnetze – `172.18.0.5,10.0.0.0/8`. Geprüft wird die Adresse des Sockets, nie ein weitergeleiteter Header. Ohne diese Variable bleibt die Header-Anmeldung aus. |
| `FRAME_ANCESTORS` | `'none'` | CSP-Ursprünge, die MySpeed in einem iframe einbetten dürfen – etwa Dashboards wie Homepage oder Heimdall. |
| `HTTPS_REDIRECT` | `true` | Netzwerk-Anfragen auf den HTTPS-Listener umleiten, wenn in `data/certs` ein Zertifikat liegt. Auf `false` setzen, wenn ein Proxy TLS übernimmt und `TRUST_PROXY` nicht gesetzt ist. |
| `ALLOW_LOCAL_NODES` | `false` | Erlaubt Nodes auf Loopback- und Link-Local-Adressen. Standardmäßig aus, damit eine Node-URL den Host nicht abtasten kann. |
| `SMTP_ALLOW_PLAINTEXT` | `false` | Erlaubt der E-Mail-Integration ein Relay ohne TLS. Standardmäßig aus: Ohne implizites TLS muss die Verbindung per STARTTLS verschlüsselt werden, sonst schlägt der Versand fehl – so kann niemand auf dem Weg das Upgrade entfernen und das Relay-Passwort mitlesen. Nur für ein Relay im eigenen Netz auf `true` setzen, das gar kein TLS spricht. |
| `ALLOWED_NODE_HOSTS` | nicht gesetzt | Beschränkt Nodes auf diese Hosts, kommagetrennt, jeweils mit optionalem Port — `192.168.1.50,myspeed.example.net:5216,[fd00::1]`. Nicht gesetzt erlaubt jeden Host außerhalb der gesperrten Bereiche. Bei einer aus dem Internet erreichbaren Instanz sinnvoll. |

#### Was geschützt ist – und was nicht

Enthalten: Anmeldedrosselung und Ratenbegrenzung pro Endpunkt, ein Limit von 100 KB
für Anfragen außerhalb der beiden Import-Endpunkte, CSP- und Anti-Framing-Header,
Node-URLs ohne Zugriff auf Loopback- und Cloud-Metadaten-Adressen sowie ein
Konfigurations-Export, der Zugangsdaten entfernt, solange nicht `?includeSecrets=true`
angehängt wird.

Trotzdem wissenswert: Nach der Anmeldung verwendet der Browser ein HttpOnly-Sitzungscookie.
Das Passwort wird nicht dauerhaft im `localStorage` gespeichert; ein dort aus einer älteren
Version verbliebenes Passwort wird beim Umstieg entfernt. Es gibt ein gemeinsames Passwort
statt einzelner Benutzerkonten. Zugangsdaten liegen
unverschlüsselt in `data/storage.db`; sichere diese Datei so sorgfältig wie einen
Passwort-Manager-Export.

</details>

### 📸 Beispiel-Screenshots

#### Startseite (Listen-Ansicht)

<img src=".github/screenshots/homepage-list.png" alt="Startseite">

#### Startseite (Statistik-Ansicht)

<img src=".github/screenshots/homepage-statistics.png" alt="Statistik">

#### Zielvergleich

<img src=".github/screenshots/target-comparison.png" alt="Zielvergleich">

#### Testziele

<img src=".github/screenshots/targets.png" alt="Testziele">

#### Seite während eines Speedtests

<img src=".github/screenshots/speed-test.gif" alt="Seite während eines Speedtests">

## Lizenz

Verbreitet unter der MIT-Lizenz. Siehe `LICENSE` für weitere Informationen.

[contributors-shield]: https://img.shields.io/github/contributors/i7Gamer/MySpeed.svg?style=for-the-badge

[contributors-url]: https://github.com/i7Gamer/MySpeed/graphs/contributors

[forks-shield]: https://img.shields.io/github/forks/i7Gamer/MySpeed.svg?style=for-the-badge

[forks-url]: https://github.com/i7Gamer/MySpeed/network/members

[stars-shield]: https://img.shields.io/github/stars/i7Gamer/MySpeed.svg?style=for-the-badge

[stars-url]: https://github.com/i7Gamer/MySpeed/stargazers

[issues-shield]: https://img.shields.io/github/issues/i7Gamer/MySpeed.svg?style=for-the-badge

[issues-url]: https://github.com/i7Gamer/MySpeed/issues

[license-shield]: https://img.shields.io/github/license/i7Gamer/MySpeed.svg?style=for-the-badge

[license-url]: https://github.com/i7Gamer/MySpeed/blob/master/LICENSE

[release-shield]: https://img.shields.io/github/v/release/i7Gamer/MySpeed.svg?style=for-the-badge

[release-url]: https://github.com/i7Gamer/MySpeed/releases/latest
