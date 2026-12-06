# Stromradar

Mobile Live-Karte des europäischen Stromnetzes – das vierte Radar nach [Zugradar](https://github.com/SquaredP/zugradar), [Schiffsradar](https://github.com/SquaredP/schiffsradar) und [Flugradar](https://github.com/SquaredP/flugradar). Zeigt Leitungen und Umspannwerke, Kraftwerke mit ihrer Leistung und – soweit veröffentlicht – was sie gerade erzeugen, dazu Strommix, Verbrauch, Netzfrequenz und Stromflüsse zwischen den Ländern.

**Live:** https://squaredp.github.io/stromradar/

## Funktionen

- **Netz auf der Karte:** Leitungen in Farben der Spannungsebene (380/400 kV rot, 220–275 kV grün, 110–150 kV grau, Gleichstrom violett), Erdkabel gestrichelt. Ab Zoom 5 alle Leitungen ab 220 kV, ab Zoom 8 auch 110–150 kV, ab Zoom 7 Umspannwerke. Antippen zeigt Spannung, Stromkreise, Betreiber und Länge.
- **Kraftwerke:** Kreise in der Farbe des Energieträgers, die Größe folgt der Leistung. Mit Live-Werten zeigt die Füllung, wie stark das Kraftwerk gerade läuft. Ab 100 MW immer, kleinere beim Hineinzoomen. Antippen zeigt Leistung, Erzeugung der letzten 24 Stunden, Baujahr, geplante Stilllegung und Links.
- **Filter:**
  - „Typen“ schaltet Energieträger einzeln (mit „Nur erneuerbar“).
  - **„Leistung“ ist der neue Bereichs-Schieberegler** mit zwei Griffen: installierte Leistung von–bis auf logarithmischer Skala (1 MW bis 10 GW) und Schnellwahl. Ein zweiter Regler filtert nach „Erzeugt gerade“ (Anteil der Leistung), sobald Live-Werte je Kraftwerk vorliegen. Der Baustein ist allgemein gebaut und lässt sich für Verbraucher oder in den anderen Radaren wiederverwenden.
  - „Netz“ schaltet Spannungsebenen und Umspannwerke, „Grenzflüsse“ die Pfeile.
- **Netz jetzt:** je Land Erzeugung, Verbrauch, Anteil erneuerbar und Überschuss oder Bedarf, Strommix als Liste, Tagesverlauf als Diagramm mit Fadenkreuz (auch als Tabelle), Netzfrequenz Kontinentaleuropas, Börsenstrompreis (Deutschland/Luxemburg) und Grenzflüsse.
- **Mein Ort:** Kraftwerke im Umkreis von 30 km nach Energieträger, die größten Anlagen und das nächste Umspannwerk.
- **Meine Anlagen:** Kraftwerke merken und ihre aktuelle Erzeugung sehen.
- Hell- und Dunkelmodus, „Was ist neu“ und „Über Stromradar“ (mit dem Stand aller Datenquellen) wie bei den Geschwistern.

## Was öffentlich ist – und was nicht

| Wunsch | Stand |
|---|---|
| Einspeisung einzelner Kraftwerke | Nur Blöcke ab 100 MW melden an ENTSO-E (Art. 16.1.A), teils mit Verzögerung. Braucht einen ENTSO-E-Schlüssel (siehe unten). |
| Strommix und Verbrauch je Land | Ja: Deutschland viertelstündlich über Energy-Charts, die anderen Länder stündlich über ENTSO-E. |
| Stromflüsse zwischen Ländern | Ja, physikalische Flüsse je Grenze. |
| Auslastung einzelner Leitungen | **Nicht öffentlich.** Die Netzbetreiber berechnen sie intern, veröffentlichen sie aber nicht. |
| Verbrauch großer Industriebetriebe | **Nicht öffentlich.** Das Marktstammdatenregister kennt nur Stammdaten der Verbraucher am Hoch- und Höchstspannungsnetz, keine Messwerte. |

## Einrichtung

1. **GitHub Pages einschalten:** *Settings → Pages → Build and deployment → Source:* „GitHub Actions“.
2. **Daten aufbauen:** *Actions → „Kraftwerke und Netz aktualisieren“ → Run workflow.* Das Netz wird Land für Land bei Overpass abgefragt; der erste Lauf dauert bis zu drei Stunden. Was in einem Lauf nicht fertig wird, holt der nächste nach (täglich um 02:17 UTC). Am Ende startet der Lauf die Veröffentlichung selbst.
3. **ENTSO-E-Schlüssel (empfohlen):** Auf [transparency.entsoe.eu](https://transparency.entsoe.eu) kostenlos registrieren, dann per E-Mail an transparency@entsoe.eu mit dem Betreff „Restful API access“ den API-Zugang für die registrierte Adresse beantragen. Danach im Konto unter *My Account Settings* einen Security Token erzeugen und im Repo unter *Settings → Secrets and variables → Actions → New repository secret* als `ENTSOE_TOKEN` hinterlegen. Ohne Schlüssel gibt es Live-Werte nur für Deutschland und keine Erzeugung je Kraftwerk.

Die Seite selbst baut sich bei jedem Push und alle 15 Minuten neu und holt dabei die Live-Werte. Energy-Charts erlaubt nur zwei Abfragen pro Minute; deshalb fragt der Workflow einmal für alle ab und nicht jedes Handy für sich.

**Zeitplan pausiert?** GitHub hält geplante Workflows in Repositories an, in denen 60 Tage lang nichts committet wurde. Dann unter *Actions* die Workflows wieder aktivieren oder eine kleine Änderung committen.

## Technik

- `index.html`: eine einzelne statische Datei mit Vanilla JavaScript, kein Build-Schritt. Rechenfunktionen stehen zwischen `/* ===== PURE ===== */` und lassen sich ohne Browser testen. Leitungen und Kraftwerke zeichnet Leaflet auf Canvas, damit auch Zehntausende Objekte flüssig bleiben.
- `vendor/`: [Leaflet](https://leafletjs.com) (BSD-2) und die Schrift Barlow (SIL OFL), wie bei den Geschwistern.
- `tools/build-plants.mjs`: Kraftwerke aus powerplantmatching, aufgeteilt in eine Datei ab 100 MW und Kacheln (10–100 MW zu 5°, 1–10 MW zu 1°).
- `tools/build-grid.mjs`: Netz aus OpenStreetMap, Land für Land, vereinfacht (Douglas-Peucker), in Kacheln (ab 220 kV zu 5°, 110–150 kV zu 1°) plus eine grobe Übersicht.
- `tools/live.mjs`: Live-Schnappschuss von Energy-Charts und ENTSO-E; fällt ein Teil aus, übernimmt es diesen Teil aus dem zuletzt veröffentlichten Stand.
- `.github/workflows/data.yml`: baut Kraftwerke und Netz täglich in den Actions-Zwischenspeicher.
- `.github/workflows/pages.yml`: holt Live-Daten und veröffentlicht alles auf GitHub Pages.
- Einstellungen, Mein Ort und gemerkte Anlagen liegen im `localStorage`.

Lokal ausprobieren (Node 22):

```sh
node tools/build-plants.mjs "" data/plants            # lädt powerplantmatching
node tools/build-grid.mjs data/grid --only DE          # fragt Overpass, dauert einige Minuten
node tools/live.mjs data/live.json data/units.json data/plants/link.json
python3 -m http.server                                 # dann http://localhost:8000 öffnen
```

## Datenschutz

Kein Konto, keine Cookies, kein Tracking, kein eigener Server. Mein Ort, Filter, Kartenausschnitt und gemerkte Anlagen bleiben im Browser. Beim Benutzen sehen GitHub Pages (Auslieferung), Esri (Kartenkacheln) und Nominatim (nur bei der Ortssuche) die IP-Adresse.

## Daten und Nutzungsbedingungen

- Stromnetz: © [OpenStreetMap](https://www.openstreetmap.org/copyright)-Mitwirkende, ODbL, über Overpass.
- Kraftwerke: [powerplantmatching](https://github.com/PyPSA/powerplantmatching) (PyPSA), CC BY 4.0.
- Strommix, Verbrauch und Grenzflüsse Deutschland, Netzfrequenz: [Energy-Charts](https://energy-charts.info) / Fraunhofer ISE, CC BY 4.0. Börsenstrompreis: Bundesnetzagentur | SMARD.de, CC BY 4.0.
- Andere Länder, Grenzflüsse Europa, Erzeugung je Block: [ENTSO-E Transparency Platform](https://transparency.entsoe.eu).
- Kartendaten: © OpenStreetMap-Mitwirkende, Esri. Ortssuche: Nominatim / OpenStreetMap.

## Lizenz

Der Code steht unter der [MIT-Lizenz](LICENSE). Die angezeigten Daten unterliegen den Lizenzen ihrer jeweiligen Anbieter.
