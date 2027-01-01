# Fontes embutidas

A CSP do app é `font-src 'self'` (veja `src-tauri/tauri.conf.json`), então as fontes vêm do bundle,
nunca de um CDN.

| Arquivo | Uso | Origem | Licença |
| --- | --- | --- | --- |
| `unbounded-variable.woff2` | Nome do app e títulos | `@fontsource-variable/unbounded@6.0.2`, subconjunto latin | OFL 1.1, `Unbounded-LICENSE.txt` |
| `onest-variable.woff2` | Todo o resto | `@fontsource-variable/onest@6.0.2`, subconjunto latin | OFL 1.1, `Onest-LICENSE.txt` |

Os pacotes npm não são dependências do projeto, só a origem dos binários.
