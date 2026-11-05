# KamZajdem

Webová aplikace, která skupině přátel pomůže vybrat místo na jídlo, kávu nebo pivo. Každý zadá preference a alergie na svém telefonu přes sdílený odkaz a aplikace najde podniky, které vyhovují všem.

Podniky a údaje o alergenech jsou **vymyšlená ukázková data** (soubor `public/index.html`, pole `PLACES`).

## Spuštění

Potřebujete Node.js 18 nebo novější. Žádné další balíčky se neinstalují.

```
node server.js
```

Aplikace běží na http://localhost:3000. Otevřete ji, vytvořte skupinu a odkaz otevřete v jiném okně nebo prohlížeči, abyste simulovali druhého člověka.

### Vyzkoušení s kamarády na stejné wifi
Zjistěte IP adresu svého počítače (například 192.168.1.20) a kamarádům pošlete `http://192.168.1.20:3000`. Odkaz na skupinu se ale odvozuje od adresy, na které jste aplikaci otevřeli, takže ji otevřete přes tuto IP adresu, ne přes `localhost`.

### Nasazení na internet (zdarma)
Například na Renderu (render.com): New, Web Service, propojit repozitář na GitHubu, Build Command nechat prázdný, Start Command `node server.js`. Odkazy pak budou fungovat odkudkoli.

Poznámka: bezplatné služby často při nasazení nebo po uspání smažou soubor `data.json`, takže se skupiny ztratí. Pro školní ukázku to stačí. Pro skutečný provoz by se data musela ukládat do databáze.

## Jak to funguje
- `server.js` je malý server bez závislostí. Drží skupiny v paměti, ukládá je do `data.json` a smaže je po 7 dnech.
- `public/index.html` je celá aplikace (vzhled, logika i ukázková data).
- Klient se serveru ptá každé 2,5 sekundy, takže všichni vidí změny skoro okamžitě.
- Každý člen má tajný token uložený v prohlížeči, takže upravovat může jen své vlastní preference.

## Co zatím chybí
- Skutečná data o podnicích (Google Places, Mapy.cz) a sbírání údajů o alergenech.
- Účty, předplatné a reklama.
- Rezervace.
- Ochrana proti zneužití ve větším měřítku.

`demo-offline.html` je starší verze bez serveru, kde všichni zadávají na jednom zařízení.
