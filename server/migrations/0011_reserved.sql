-- Platzhalter: Version 0011 ist auf einem parallelen Zweig (Video-Werkzeug) vergeben.
-- Der Migrator verlangt lückenlose Versionen; bis zum Zusammenführen hält diese leere
-- Migration die Nummer frei, damit 0012_excel_csv.sql angewendet werden kann.
-- Beim Zusammenführen diese Datei löschen (die echte 0011 ersetzt sie) und die
-- Werkzeugliste in 0012 um das Video-Werkzeug ergänzen. Zwei Dateien mit Version
-- 0011 lässt LoadMigrations nicht zu: der Fehler fällt sofort auf.
SELECT 1;
