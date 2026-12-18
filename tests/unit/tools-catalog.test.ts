import { describe, expect, it } from 'vitest';
import { availableTools, availableToolsByAction, availableToolsByCategory, getTool } from '../../src/data/tools';

describe('Werkzeugkatalog nach Aktion', () => {
  const titlesOf = (id: string) =>
    availableToolsByAction.find((group) => group.action.id === id)?.tools.map((tool) => tool.title);

  it('gruppiert Konvertieren, Komprimieren, Skalieren, Drehen, Teilen und Zusammenführen in dieser Reihenfolge', () => {
    expect(availableToolsByAction.map((group) => group.action.title)).toEqual([
      'Konvertieren',
      'Komprimieren',
      'Skalieren',
      'Drehen',
      'Teilen',
      'Zusammenführen',
    ]);
  });

  it('ordnet Audio unter Konvertieren und PDF unter Komprimieren', () => {
    expect(titlesOf('convert')).toEqual(['Bilder konvertieren', 'Markdown zu PDF', 'Bild zu PDF', 'Word zu PDF', 'PDF zu Bild', 'Audio konvertieren', 'Video konvertieren', 'Excel zu CSV']);
    expect(titlesOf('compress')).toEqual(['Bilder komprimieren', 'PDF komprimieren']);
    expect(titlesOf('resize')).toEqual(['Bilder skalieren']);
    expect(titlesOf('rotate')).toEqual(['PDF drehen']);
    expect(titlesOf('split')).toEqual(['PDF teilen']);
    expect(titlesOf('merge')).toEqual(['PDF zusammenführen']);
  });

  it('führt Video konvertieren in der eigenen Kategorie Video', () => {
    expect(getTool('video-konvertieren')).toMatchObject({ title: 'Video konvertieren', href: '/video/konvertieren', category: 'video', action: 'convert' });
  });

  it('führt Bild zu PDF unter /pdf/aus-bildern', () => {
    expect(getTool('image-pdf')).toMatchObject({ title: 'Bild zu PDF', href: '/pdf/aus-bildern', category: 'pdf' });
  });

  it('führt Word zu PDF in der Kategorie PDF unter /pdf/aus-word', () => {
    expect(getTool('docx-pdf')).toMatchObject({ title: 'Word zu PDF', href: '/pdf/aus-word', category: 'pdf', operation: 'konvertieren', action: 'convert', available: true });
    expect(availableToolsByCategory.find((group) => group.category.id === 'pdf')?.tools.map((tool) => tool.id)).toContain('docx-pdf');
  });

  it('führt Excel zu CSV in der eigenen Kategorie Daten unter /daten/excel-csv', () => {
    expect(getTool('excel-csv')).toMatchObject({ title: 'Excel zu CSV', href: '/daten/excel-csv', category: 'daten', action: 'convert' });
    expect(availableToolsByCategory.map((group) => group.category.title)).toEqual(['Bilder', 'PDF', 'Audio', 'Video', 'Daten']);
    expect(availableToolsByCategory.at(-1)?.tools.map((tool) => tool.id)).toEqual(['excel-csv']);
  });

  it('enthält jedes verfügbare Werkzeug genau einmal', () => {
    const ids = availableToolsByAction.flatMap((group) => group.tools.map((tool) => tool.id));
    expect([...ids].sort()).toEqual(availableTools.map((tool) => tool.id).sort());
  });
});

describe('Werkzeugtexte', () => {
  it('hat zu jedem Werkzeug einen Satz als Einleitung', () => {
    for (const tool of availableTools) {
      expect(tool.lead, tool.id).toMatch(/^[^.!?]+[.]$/);
    }
  });

  it('getTool liefert den Eintrag und wirft bei unbekannter Kennung', () => {
    expect(getTool('pdf-komprimieren').href).toBe('/pdf/komprimieren');
    expect(getTool('pdf-drehen').href).toBe('/pdf/drehen');
    expect(getTool('pdf-teilen').href).toBe('/pdf/teilen');
    expect(() => getTool('gibt-es-nicht')).toThrow();
  });
});
