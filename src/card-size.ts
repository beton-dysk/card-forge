/**
 * Cards whose size follows their data: a template with `heightField` takes each card's trim
 * height from that field (e.g. a flight track is longer with more spaces). Pure, for the
 * renderer and the exporters.
 */
import type { LoadedTemplate } from './loader.ts';
import type { CardData } from './schema.ts';
import { round } from './units.ts';

/** The card's own height in mm, or the template's when it names none. */
export function cardHeight(def: LoadedTemplate['def'], card: CardData): number {
  const value = def.heightField === undefined ? undefined : Number(card[def.heightField]);
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : def.size.height;
}

/** The template as this card uses it: its height, with every layer's y and height to scale. */
export function cardTemplate(template: LoadedTemplate, card: CardData): LoadedTemplate {
  const { size } = template.def;
  const height = cardHeight(template.def, card);
  if (height === size.height) return template;
  const scale = height / size.height;
  return {
    ...template,
    def: { ...template.def, size: { width: size.width, height } },
    layers: template.layers.map((layer) => {
      const [x, y, w, h] = layer.box;
      return { ...layer, box: [x, round(y * scale, 3), w, round(h * scale, 3)] as typeof layer.box };
    }),
  };
}
