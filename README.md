# Ookla Speedtest Explorer — Georgia

ინტერაქტიული ვებ-აპლიკაცია საქართველოს მუნიციპალიტეტების ინტერნეტის სიჩქარის (ფიქსირებული და მობილური) ვიზუალიზაციისთვის **Ookla Open Data**-ს საფუძველზე.

## მონაცემთა წყარო

აპლიკაცია იყენებს მონაცემებსა და მუნიციპალიტეტების საზღვრებს რეპოზიტორიიდან:
`https://github.com/caucasusoffline/maptest`

- `data/metadata.json`, `data/trend_fixed.json`, `data/trend_mobile.json`
- `data/georgia_<type>_<YYYY_Q#>_agg.json` და `data/georgia_<type>_<YYYY_Q#>.geojson`
- `municipality.geojson`

წყაროს შეცვლა შესაძლებელია `VITE_DATA_REPO_URL` ცვლადით (იხილეთ `.env.example`).

## ლოკალური გაშვება

```bash
npm install
npm run dev
```

შემოწმება და აწყობა:

```bash
npm run lint
npm run build
```

## GitHub Pages-ზე გამოქვეყნება

1. GitHub რეპოზიტორიის **Settings → Pages → Build and deployment**-ში აირჩიეთ **Source: GitHub Actions**.
2. `main` ბრენჩზე ყოველი push-ისას `.github/workflows/deploy.yml` ავტომატურად ააწყობს და გამოაქვეყნებს საიტს.
3. კვარტალური მონაცემების განახლებას უზრუნველყოფს `.github/workflows/update_data.yml` (`python fetch_ookla_georgia.py`).

## მონაცემთა ლიცენზია

მონაცემები ეფუძნება [Ookla Open Data](https://github.com/teamookla/ookla-open-data) ნაკრებს.
