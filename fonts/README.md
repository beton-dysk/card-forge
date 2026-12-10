# Fonts

`fonts.yaml` lists the shared font families. Each one comes from an `@fontsource/*` npm
package and must be licensed under the SIL Open Font License (OFL). The loader checks
the package metadata and refuses anything else.

| Family | Package | License |
|---|---|---|
| Oswald | `@fontsource/oswald` | OFL-1.1, Copyright 2016 The Oswald Project Authors |
| Source Sans 3 | `@fontsource/source-sans-3` | OFL-1.1 (Source Sans 3, Adobe; packaged by Google Fonts) |
| Saira | `@fontsource/saira` | OFL-1.1, Copyright 2016 The Saira Project Authors (Omnibus-Type) |
| Saira Condensed | `@fontsource/saira-condensed` | OFL-1.1, Copyright 2016 The Saira Project Authors (Omnibus-Type) |

The full license texts ship with the packages (`node_modules/@fontsource/*/LICENSE`) and are
copied to `dist/licenses/` by the build.

To add a family: `npm install @fontsource/<id>`, add it to `fonts.yaml` and declare the
weights and styles a template needs in its `fonts:` list.

A template may also bring its own OFL font: put the `.woff2` file and its `OFL.txt` in the
template directory (or in a subdirectory of `fonts/`) and give `src` in the template's
`fonts:` entry. The loader warns when the license file is missing.
