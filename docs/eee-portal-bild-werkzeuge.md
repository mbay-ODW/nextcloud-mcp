# eee-portal-MCP: Bilder, PDF-Seiten und OCR für Agents

Übergabe aus dem Nextcloud-MCP (Stand 11.12.2026). Dort laufen die vier Werkzeuge seit dem 10.12.2026 live.
Ziel: Dieselben Fähigkeiten im eee-portal-MCP bereitstellen, mit Pfaden relativ zum Projektordner
(`onedrive_pfad`), so wie es `ea_lastgang_einlesen` bereits macht.

> **Hinweis für die eee-Session:** Den Aufbau des eee-portals (Sprache, Dateizugriff, Werkzeug-Registrierung,
> Dockerfile) kenne ich aus dieser Session nicht. Alles unter „Umsetzung im eee-portal“ ist ein Vorschlag.
> Bitte am vorhandenen Code von `ea_lastgang_einlesen` und `erfassung_fotos_*` ausrichten.

---

## 1. Warum

Beim Energieaudit ID Logistics (P-2026-008, Begehung Dortmund 16.11.2026) konnten Agents drei Dinge nicht auswerten:
- Begehungsfotos von Typenschildern
- Fotos in PDF-Begehungsformularen
- gescannte Rechnungen ohne Textebene

Die Text-Werkzeuge liefern dafür nur leeren Text oder „needs_ocr“. Der Umweg über Browser-Screenshots war langsam.

Im eee-portal arbeitet der Agent projektbezogen (Projektnummer bzw. UUID plus Ordner aus der Vorlage).
Deshalb sollen die Werkzeuge dort mit Projekt und relativem Pfad arbeiten statt mit absoluten Nextcloud-Pfaden.

## 2. Referenzimplementierung (Nextcloud-MCP)

Repo `mbay-ODW/nextcloud-mcp`, Stand `main` 402f9a1 ([PR #6](https://github.com/mbay-ODW/nextcloud-mcp/pull/6)
und [PR #7](https://github.com/mbay-ODW/nextcloud-mcp/pull/7)). Die Dateien lassen sich fast 1:1 übernehmen, wenn das eee-portal in Node/TypeScript geschrieben ist:

| Datei | Inhalt |
|---|---|
| `src/utils/images.ts` | Decodieren (inkl. HEIC), EXIF-Drehung, Crop in %, JPEG-Encoding mit Größenbudget, EXIF-Datum, Kontaktbogen mit Nummern-Badges (SVG-Bitmap-Ziffern, keine Schriften nötig), `mapLimit` |
| `src/utils/pdfImages.ts` | poppler-Aufrufe: `pdfinfo`, `pdftoppm` (Seite rendern), `pdfimages -list` / `-j -png` (eingebettete Fotos) |
| `src/utils/paperless.ts` | Paperless-Client: Instanzen aus der Umgebung, Namen → IDs, `post_document`, Task-Polling, `taskOutcome` (Paperless 2.x **und** 3.x) |
| `src/tools/media.ts` | Die vier Werkzeuge mit Zod-Schemas, Grenzen und Fehlermeldungen |
| `src/api/NextcloudAPI.ts` | `listMedia`, `statMedia`, `pathForFileId` (WebDAV SEARCH), `getFileHead` (Range 256 KB für EXIF), `getPreview` (Preview-API) |
| `test/media.test.js` | 15 Tests mit Fake-Nextcloud und Fake-Paperless, gute Vorlage |

Abhängigkeiten: `sharp` ^0.35.6, `exifr` ^7.1.3, `heic-decode` ^2.1.0, zur Laufzeit außerdem `poppler-utils`.

## 3. Werkzeuge (Vorschlag für Namen und Parameter im eee-Stil)

Allen Werkzeugen gemeinsam: `projekt` (Projektnummer wie `P-2026-008` oder UUID) und `onedrive_pfad`
(relativ zum Projektordner), alternativ `file_id`. Beides gleichzeitig führt zu einem Fehler.
Pfade dürfen den Projektordner nicht verlassen; `..` und absolute Pfade werden abgelehnt.

### 3.1 `datei_bild` (entspricht `get_image`)
- **Parameter:**
  - `max_px` 200–2400, Standard 1600
  - `crop` `[x0,y0,x1,y1]` in % (0–100, x0<x1, y0<y1)
  - `rotate` `auto|0|90|180|270`
    - `auto` wendet die EXIF-Orientierung an.
    - 90/180/270 drehen danach zusätzlich im Uhrzeigersinn.
- **Antwort:**
  - Image-Content (JPEG)
  - Textteil mit Dateiname, Pfad, file_id, Aufnahmezeit (EXIF), Kamera, Originalgröße und gesendeter Größe
- **Formate:**
  - JPEG, PNG, WebP, GIF, TIFF
  - HEIC/HEIF über `heic-decode` (libheif-WASM, sharp kann HEIC nicht zuverlässig)
- **Grenzen:** Dateien über 20 MB mit klarer Meldung ablehnen. Die Antwort enthält höchstens ca. 1,5 MB Base64.

### 3.2 `ordner_kontaktbogen` (entspricht `contact_sheet`)
- **Parameter:**
  - `columns` Standard 6
  - `thumb_px` Standard 240
  - `page` ab 1, 36 Bilder je Blatt
  - `recursive` Standard false
- **Antwort:**
  - Nummeriertes Raster als JPEG
  - Markdown-Tabelle `Nr | Datei | file_id | Aufnahmezeit` (die Nummer im Bild entspricht der Nr in der Tabelle)
  - Hinweis „Blatt x von y“ und wie man das nächste Blatt öffnet
- **Sortierung:**
  1. EXIF-Aufnahmezeit
  2. falls fehlend: Datum im Dateinamen (`20261116_120942`, `IMG_20261116_…`)
  3. sonst Änderungsdatum, danach Name
- **Videos:** werden nur in der Tabelle als „Video“ gelistet (auf Blatt 1).
- **Grenzen:**
  - Über 500 Dateien wird kein EXIF mehr gelesen; Sortierung nach Dateiname plus Hinweis.
  - Über 5000 Einträge: Fehler mit der Bitte, einen Unterordner zu wählen.
  - Eine Seite außerhalb des Bereichs gibt einen klaren Fehler.

### 3.3 `pdf_seite_bild` (entspricht `pdf_page_image`)
- **Parameter:**
  - `page`
  - `dpi` 50–300, Standard 150
  - `max_px` Standard 2000
  - `crop`, `rotate`
  - `extract_images` (Standard false)
  - `image=n`
- **Mit `extract_images=true`:**
  - Liefert die eingebetteten Fotos in Originalauflösung, höchstens 6, die größten zuerst.
  - Bilder unter 100 px werden übersprungen.
  - Mit `image=n` kommt ein einzelnes Bild in voller Größe.
  - Hat die Seite keine Fotos, wird die Seite gerendert und das im Text vermerkt.
- **Warum:** Bei Begehungsformularen sind die eingebetteten Fotos schärfer als die gerenderte Seite.

### 3.4 `an_paperless` (entspricht `send_to_paperless`)
- **Parameter:**
  - `instance` geb (Standard) / privat
  - `title`, `correspondent`, `document_type`, `tags` (Namen oder IDs)
  - `wait` (Standard true, bis 120 s)
- **Antwort:**
  - `document_id` oder `duplicate_of` mit Meldung
  - bei Timeout die `task_id`
  - Hinweis `next`: Text mit dem Paperless-MCP `get_document_content` lesen
- **Grenzen:** Namen, die in Paperless nicht existieren, führen zu einem Fehler (nicht stillschweigend anlegen). Dateien sind bis 100 MB erlaubt.
- **Idee fürs Portal:** Die Paperless-ID am Projekt bzw. an der Datei vermerken, z. B. als Logbuch- oder Aktivitätseintrag.

## 4. Erkenntnisse aus dem Live-Betrieb (wichtig)

1. **Paperless 3.x** (live: 3.4.2) liefert Tasks in einem anderen Format:
   - `result_data: {document_id?, duplicate_of?, duplicate_in_trash?, error?}`
   - `related_document_ids: [..]`
   - `result` ist oft `null`.

   Ohne Anpassung kommt „failure“ ohne Meldung zurück. Die Funktion `taskOutcome` aus `src/utils/paperless.ts`
   übernehmen; sie wertet 2.x **und** 3.x aus.
2. **Paperless im Docker-Netz:**
   - GEB: `http://paperless-geb-webserver-1:8000`
   - privat: `http://paperless-webserver-1:8000`
   - Der eee-Container muss im passenden Netz hängen.
   - Tokens nur als Secret-Datei einbinden (`PAPERLESS_<NAME>_TOKEN_FILE`), nie im Klartext.
   - Token-Dateien auf dem Host:
     - `/mnt/apps/secrets/paperless-geb/paperless_api_key`
     - `/mnt/apps/secrets/paperless/mcp_paperless_api_key`
3. **Nextcloud-Preview-API** `/index.php/core/preview?fileId=…&x=…&y=…&a=1` akzeptiert Basic Auth mit dem App-Passwort. Live hat sie 121 von 121 Vorschaubildern geliefert, was den Kontaktbogen stark beschleunigt. Als Fallback dient das Original.
4. **EXIF ohne Volldownload:**
   - Zuerst die WebDAV-Property `nc:metadata-photos-original_date_time` lesen.
   - Sonst per HTTP-Range die ersten 256 KB holen.
   - Ergebnisse nach `path|etag` cachen.
5. **Docker:**
   - Das Produktions-Image braucht `apk add poppler-utils` (Alpine) bzw. `apt-get install poppler-utils`.
   - `sharp` hat native Binaries, deshalb `npm ci --omit=dev` in der **Zielplattform-Stage** ausführen und nicht `node_modules` aus einer Build-Stage einer anderen Architektur kopieren. Der Multi-Arch-Build (amd64/arm64) lief so in CI.
   - In CI vor den Tests ebenfalls poppler-utils installieren.
6. **Typenschilder:** Bei 1600 px sind sie ohne Crop gut lesbar (Weger ZL 96 WF, getestet). Bei kleinen Schildern hilft `crop` mehr als ein höheres `max_px`.
7. **Bildgröße:** Das JPEG erst mit Qualität 85, dann 75, dann 65 kodieren. Passt es danach noch nicht ins Budget, die Größe in 0,8er-Schritten verkleinern. Das Budget liegt bei ca. 1,5 MB Base64, sonst lehnen manche Clients die Antwort ab.

## 5. Umsetzung im eee-portal (Vorschlag)

1. **Pfadauflösung:** Wie bei `ea_lastgang_einlesen`, also Projekt → Projektordner → `onedrive_pfad`. Die vorhandene Funktion wiederverwenden, keine zweite Logik bauen.
2. **Speicherzugriff:**
   - Läuft der Projektordner im eee-portal über Nextcloud-WebDAV, lassen sich `listMedia`, `getFileHead` und `getPreview` direkt übernehmen.
   - Läuft er über OneDrive/Graph (der Name `onedrive_pfad` und `onedrive_delta` deuten darauf hin), dann:
     - für Thumbnails `/thumbnails` der Graph-API statt der Nextcloud-Preview nutzen
     - für EXIF die Facette `photo.takenDateTime` aus der Graph-API, sonst einen Range-Download
     - **Bitte im eee-Code prüfen, welcher Speicher tatsächlich dahinterliegt.**
3. **Werkzeuge registrieren:**
   - Präfix nach eee-Konvention. Vorschlag: ohne Präfix wie `datei_bild` oder mit `datei_`; bitte an die bestehenden Werkzeugnamen anpassen.
   - In der Server-Instruktion ergänzen: „Text-Werkzeuge sehen keine Bilder oder Scans, dafür diese Werkzeuge nutzen.“
4. **Optional:** `erfassung_fotos_lesen` und `ordner_kontaktbogen` verbinden, damit der Agent passende Fotos direkt als Gebäudefotos übernehmen kann.
5. **Rechte:** Dieselben wie beim bestehenden Dateizugriff. Nur lesend, außer `an_paperless`, das in Paperless schreibt.

## 6. Abnahme (mit echten Daten, P-2026-008)

Projektordner: `1049 - Soder/332 - EAUD` (in der GEB-Nextcloud: `/Projekte/1049 - Soder/332 - EAUD`).

1. `ordner_kontaktbogen` auf `02 Bestandsaufnahme/01 Dortmund 261116`
   - Erwartet: 4 Blätter (36/36/36/13), insgesamt 121 Fotos.
   - Das Video `20261116_113454.mp4` ist gelistet.
   - Seite 5 liefert einen klaren Fehler.
2. `datei_bild` auf `…/20261116_120942.jpg` (GEB-file_id 34166)
   - Weger air solutions, Typ ZL 96 WF, 4450 m³/h, 2,5 kW, Baujahr 2015.
   - Das Schild ist bei 1600 px lesbar.
3. `pdf_seite_bild` mit `extract_images=true` auf
   `…/Formulare_20-11-2026/IDL_Halle_3__16.11.2026__11.34_Uhr_16-11-2026_12_52.pdf`, Seite 2
   - Liefert 3 Bilder.
   - Auf Bild 1 ist „Atlas Copco GA75L VSD+“ zu lesen.
4. `an_paperless` mit „Kaltbandstr. 7 Gas Jahresabrechnung 2025.pdf“
   - Ergebnis: Dublette von Paperless-GEB Dok. 371 (mit Meldung).
   - Der Paperless-MCP liest daraus 513.226 kWh.
5. Fehlerfälle prüfen:
   - Bild über 20 MB
   - Ordner mit mehr als 500 Dateien
   - Pfad außerhalb des Projektordners
   - unbekanntes Tag
   - `path` und `file_id` gleichzeitig angegeben

## 7. Danach

- Memory-Service `interne-it` mit Subtopic `eee-portal` aktualisieren: Deploy-Stand und Abnahme. Querverweis auf den Eintrag
  `interne-it / nextcloud-mcp` („Nextcloud-MCP: Bilder, PDF-Seiten und Paperless-Übergabe …“).
- Den Pfad zum privaten Paperless hat bisher keiner live getestet, weder im Nextcloud-MCP noch im eee-portal.
