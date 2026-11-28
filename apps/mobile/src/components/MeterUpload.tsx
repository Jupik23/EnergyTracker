import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { decodeMeterFile, type MeterParseResult, type TimeConvention } from '@energy/core';
import { pickTextFile } from '../lib/pickFile';
import { formatNumber } from '../lib/format';
import { FONT, useTheme } from '../lib/theme';
import { Chip, Muted } from './ui';

export interface MeterFile {
  name: string;
  text: string;
  valueColumn?: number;
  timeConvention?: TimeConvention;
}

const fmtDate = (ms: number) =>
  new Intl.DateTimeFormat('pl-PL', {
    timeZone: 'Europe/Warsaw',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(ms));

/** File picker, summary of what was read, and overrides for when detection guesses wrong. */
export function MeterUpload({
  file,
  parsed,
  error,
  missingPriceShare,
  onChange,
}: {
  file: MeterFile | null;
  parsed: MeterParseResult | null;
  error: string | null;
  /** Share of the file's hours without an RCE price (dynamic tariff only). */
  missingPriceShare: number;
  onChange: (f: MeterFile | null) => void;
}) {
  const t = useTheme();
  const [busy, setBusy] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const [showHow, setShowHow] = useState(!file);

  const pick = async () => {
    setPickError(null);
    setBusy(true);
    try {
      const f = await pickTextFile();
      if (f) onChange({ name: f.name, text: decodeMeterFile(f.bytes) });
    } catch (e) {
      setPickError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <View style={styles.row}>
        <Pressable
          onPress={pick}
          accessibilityRole="button"
          style={[styles.button, { backgroundColor: t.accent }]}
        >
          <Text style={styles.buttonText}>{file ? 'Wybierz inny plik' : '📄 Wybierz plik CSV'}</Text>
        </Pressable>
        {busy && <ActivityIndicator />}
        {file && !busy && (
          <Pressable onPress={() => onChange(null)} accessibilityRole="button">
            <Text style={{ color: t.textMuted, fontSize: FONT.small }}>Usuń plik</Text>
          </Pressable>
        )}
      </View>
      <Muted>Plik czytamy tylko na tym urządzeniu — nie wysyłamy go nigdzie.</Muted>

      {pickError && <Text style={{ color: t.text }}>⚠ Nie udało się otworzyć pliku: {pickError}</Text>}
      {file && error && (
        <Text style={{ color: t.text }}>
          ⚠ {file.name}: {error}
        </Text>
      )}

      {file && parsed && (
        <View style={[styles.summary, { borderColor: t.grid }]}>
          <Text style={{ color: t.text, fontWeight: '600', fontSize: FONT.small }}>{file.name}</Text>
          <Text style={{ color: t.text, fontSize: FONT.small }}>
            {fmtDate(parsed.from)} – {fmtDate(parsed.to)} ({parsed.days} dni) ·{' '}
            {formatNumber(parsed.totalKwh)} kWh · pomiary co {parsed.intervalMinutes} min
          </Text>
          {parsed.exportRows > 0 && (
            <Muted>Pominąłem energię oddaną do sieci ({parsed.exportRows} wierszy).</Muted>
          )}
          {parsed.warnings.map((w) => (
            <Muted key={w}>⚠ {w}</Muted>
          ))}
          {missingPriceShare > 0.1 && (
            <Muted>
              ⚠ Ceny RCE mamy z ostatnich 12 miesięcy; dla {formatNumber(missingPriceShare * 100)}% godzin z
              pliku taryfę dynamiczną liczymy średnią ceną.
            </Muted>
          )}

          {parsed.valueCandidates.length > 1 && (
            <>
              <Muted>Kolumna ze zużyciem (pobraną energią):</Muted>
              <View style={styles.chips}>
                {parsed.valueCandidates.map((i) => (
                  <Chip
                    key={i}
                    label={parsed.columns[i]!}
                    selected={i === parsed.valueColumn}
                    onPress={() => onChange({ ...file, valueColumn: i })}
                  />
                ))}
              </View>
            </>
          )}
          {parsed.format === 'long' && (
            <>
              <Muted>Godzina w pliku oznacza:</Muted>
              <View style={styles.chips}>
                <Chip
                  label="początek pomiaru"
                  selected={parsed.timeConvention === 'start'}
                  onPress={() => onChange({ ...file, timeConvention: 'start' })}
                />
                <Chip
                  label="koniec pomiaru"
                  selected={parsed.timeConvention === 'end'}
                  onPress={() => onChange({ ...file, timeConvention: 'end' })}
                />
              </View>
            </>
          )}
        </View>
      )}

      <Pressable onPress={() => setShowHow(!showHow)} accessibilityRole="button">
        <Text style={{ color: t.accent, fontSize: FONT.small, fontWeight: '600' }}>
          {showHow ? '▾' : '▸'} Skąd wziąć plik?
        </Text>
      </Pressable>
      {showHow && (
        <View style={{ gap: 4 }}>
          <Muted>
            Jeśli masz licznik zdalnego odczytu, operator udostępnia zużycie godzinowe w swoim serwisie
            internetowym (np. TAURON eLicznik, Energa Mój Licznik, PGE eBOK, Enea, Stoen). Szukaj danych
            godzinowych lub profilu zużycia i eksportu do CSV — najlepiej za ostatnie 12 miesięcy.
          </Muted>
          <Muted>
            Rozpoznajemy plik automatycznie: jeden wiersz na godzinę (lub 15 min) albo jeden wiersz na dzień z
            24 kolumnami. Jeśli wynik wygląda dziwnie, popraw kolumnę lub znaczenie godziny powyżej.
          </Muted>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
  button: { borderRadius: 999, paddingHorizontal: 16, paddingVertical: 8 },
  buttonText: { color: '#ffffff', fontWeight: '700', fontSize: FONT.small },
  summary: { borderWidth: 1, borderRadius: 12, padding: 10, gap: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
