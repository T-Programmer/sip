/**
 * [INPUT]: MediaWorkspace 提供校准段落、试听时间和跳转。audioCues 配对双语句子。
 * [OUTPUT]: AudioSubtitles 显示可重听的当前句和可跳转的下一句。DesktopSubtitles 在独立的桌面浮窗显示当前句。
 * [POS]: 音频双栏视图优先显示完整当前句。共用字幕偏好与译文，不请求转写，也不启动第二个播放器。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal, Text, View } from "nsh";
import { currentWindow, displays, Window } from "nsh/desktop";
import type { EpisodeDetail, TranscriptSegment } from "../types";
import { companionPrefs, sipSettings } from "../store/appStore";
import { audioCues, captionLines, type AudioCue } from "../utils/audioCues";
import { isNonChineseText } from "../utils/bilingual";
import { resolveEnglishFontFamily, resolveEnglishFontSize, resolveFontFamily } from "../utils/fonts";
import { formatClock } from "../utils/format";
import { hudDisplay } from "../utils/hudPlacement";
import { t } from "../utils/i18n";
import { Ico, RotateCcw, X } from "./Icons";
import { SipTooltip } from "./SipTooltip";

interface AudioTimeline {
  detail: () => EpisodeDetail;
  lines: () => TranscriptSegment[];
  index: () => number;
  time: () => number;
}

function audioTrack(props: AudioTimeline, compact: () => boolean) {
  // 进度条拖动只预览。处在无声片段时不把上句一直留在屏幕上。
  const row = computed(() => {
    const playing = props.index();
    if (playing >= 0) return playing;
    const lines = props.lines();
    const at = props.time();
    let lo = 0, hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid].start < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  });
  const cues = (i: number) => audioCues(
    props.lines()[i], props.detail().zh?.[i], props.detail().study, compact(),
  );
  const current = computed(() => cues(row()));
  const following = computed(() => cues(row() + 1));
  const piece = computed(() => {
    const parts = current();
    if (parts.length < 2) return 0;
    const at = props.time();
    let i = 0;
    while (i + 1 < parts.length && parts[i + 1].start <= at) ++i;
    return i;
  });
  const now = computed(() => current()[piece()]);
  const waiting = computed(() => props.index() < 0 && props.time() > 0);
  const next = computed(() => current()[piece() + 1] ?? following()[0]);
  return { now, waiting, next };
}

function subtitleLines(cue: AudioCue) {
  return captionLines(cue, sipSettings().subtitleMode, sipSettings().subtitleOrder !== "orig-first");
}

export function DesktopSubtitles(props: AudioTimeline & { close: () => void }) {
  const screen = hudDisplay(displays(), currentWindow().state()?.display?.id);
  if (!screen) return null;
  const { origin, size } = screen.visibleBounds;
  const width = Math.min(820, Math.floor(size.width * 0.9));
  const position = {
    x: Math.round(origin.x + (size.width - width) / 2),
    y: Math.round(origin.y + Math.max(0, size.height - 150)),
  };
  const { now } = audioTrack(props, () => true);
  const lines = computed(() => {
    const cue = props.index() >= 0 ? now() : undefined;
    return cue ? subtitleLines(cue) : [];
  });
  const fontSize = () => Math.min(26, (sipSettings().subtitleFontSize || 15) + 6);

  return <Window id="desktop-subtitles" kind="panel" title={t("media.desktopSubtitles")}
    open={lines().length > 0} onOpenChange={props.close}
    display={screen.id} defaultPosition={position} defaultSize={{ width, height: 90 }}
    restoreBounds sizeToContent="height" frame="none" transparent shadow={false}
    level="floating" workspaces="all" focusable={false} activate={false} resizable={false}>
    <View desktop={{ windowDrag: true }} class="relative rounded-2xl px-10 py-3 gap-1"
      style={{ backgroundColor: "rgba(16, 18, 22, 0.84)", cursor: "grab" }}>
      <View testID="desktop-current" accessibilityLabel={lines().join(" ")} class="gap-1">
        <Each of={lines()}>{(line, index) =>
          <Text class={index() === 0 ? "text-center text-white font-medium" : "text-center text-white/80"}
            adjustsFontSizeToFit minimumFontScale={0.7}
            style={{ fontSize: fontSize() - index() * 3, numberOfLines: 2 }}>{line()}</Text>
        }</Each>
      </View>
      <View testID="desktop-subtitle-close" role="button" accessibilityLabel={t("media.hideDesktopSubs")}
        desktop={{ windowDrag: false }} onPress={props.close} style={{ cursor: "pointer" }}
        class="absolute right-2 top-2 w-7 h-7 items-center justify-center rounded-full hover:bg-white/15">
        <Ico icon={X} size={15} class="text-white/70" />
      </View>
    </View>
  </Window>;
}

export function AudioSubtitles(props: AudioTimeline & { seek: (at: number) => void }) {
  const width = signal(600);
  const height = signal(360);
  const compact = computed(() => width() < 510 || height() < 255);
  const { now, waiting, next } = audioTrack(props, compact);
  const currentHeight = signal(140);
  // 以排版后的实际高度为准。先尊重用户开关，再在空间足够时展示下一句预读。
  const showNext = computed(
    () =>
      sipSettings().audioSubtitlesShowNext !== false &&
      height() - currentHeight() >= (width() < 460 ? 208 : 178)
  );
  const font = computed(() => resolveFontFamily(companionPrefs().subtitleFont));
  const latin = computed(() => resolveEnglishFontFamily(
    sipSettings().englishFontFamily, companionPrefs().subtitleFont,
  ));

  function Caption(p: { cue: () => AudioCue; preview?: boolean }) {
    const pair = computed(() => subtitleLines(p.cue()));
    const upcoming = () => Boolean(p.preview) || waiting();
    const action = () => t(upcoming() ? "media.nextSentence" : "media.replaySentence");
    const stamp = () => formatClock(p.cue().start);

    const sizeLimit = computed(() => {
      if (p.preview) return 18;
      const maxSize = compact() ? 22 : 31;
      if (height() >= 8 * maxSize * 1.5 + 46) return maxSize;
      // 预留时间戳和间距。按中英文字宽估算行数，大字号优先在窄屏换行。
      const available = Math.max(1, Math.min(700, width()) - 24);
      const widths = pair().map(s => s.length * (isNonChineseText(s) ? 0.55 : 1));
      for (let size = maxSize; size > 13; --size) {
        const rows = widths.reduce((n, em) => n + Math.min(4, Math.ceil(em * size / available)), 0);
        if (rows * Math.round(size * 1.5) + 46 <= height()) return size;
      }
      return 13;
    });

    function Line(l: { second?: boolean }) {
      const text = () => pair()[l.second ? 1 : 0] ?? "";
      const foreign = computed(() => isNonChineseText(text()));
      const size = computed(() => {
        const base = sipSettings().subtitleFontSize || 15;
        const emphasis = p.preview ? 0 : compact() ? 4 : 7;
        const nominal = l.second ? base + (p.preview ? -1 : 1) : base + emphasis;
        const chosen = foreign() ? resolveEnglishFontSize(nominal, sipSettings().englishFontSizeOffset, 12, 32) : nominal;
        return Math.min(chosen, sizeLimit());
      });
      return <Text
        testID={"audio-" + (p.preview ? "next" : "current") + (l.second ? "-secondary" : "-primary")}
        class={l.second || upcoming() ? "text-muted-foreground text-center" : "text-foreground text-center"}
        adjustsFontSizeToFit minimumFontScale={0.72}
        style={{
          fontFamily: foreign() ? latin() : font(),
          fontSize: size(), lineHeight: Math.round(size() * 1.5),
          fontWeight: l.second || upcoming() ? "400" : "500",
          numberOfLines: p.preview ? 3 : 4,
        }}>{text()}</Text>;
    }

    return <View testID={p.preview ? "audio-next" : "audio-current"} role="button"
      accessibilityLabel={action() + " " + stamp() + " " + pair().join(" ")}
      tooltip={<SipTooltip label={action} placement="top" />}
      onPress={() => props.seek(p.cue().start)}
      onLayout={e => { if (!p.preview) currentHeight.set(Math.ceil(e.bounds.size.height)); }}
      style={{ cursor: "pointer", flexShrink: 0, maxWidth: p.preview ? 620 : 700 }}
      class="w-full items-center rounded-xl py-2 px-3 gap-1.5 hover:bg-accent active:opacity-75">
      <View class="flex-row items-center gap-1">
        <If when={!upcoming()} else={<Text class="text-[11px] text-muted-foreground">{t("media.nextSentence")}</Text>}>
          <Ico icon={RotateCcw} size={12} class="text-sip-accent" />
        </If>
        <Text class={upcoming() ? "text-[11px] font-mono text-muted-foreground" : "text-[12px] font-mono font-medium text-sip-accent"}>
          {stamp()}
        </Text>
      </View>
      <Line />
      <If when={Boolean(pair()[1])}><Line second /></If>
    </View>;
  }

  return <View testID="audio-subtitles" class="flex-1 min-h-0 items-center justify-start overflow-hidden"
    style={{
      paddingTop: Math.min(36, Math.max(10, Math.round(height() * 0.075))),
      paddingBottom: 12,
    }}
    onLayout={e => {
      width.set(Math.round(e.bounds.size.width));
      height.set(Math.round(e.bounds.size.height));
    }}>
    <If when={now()}>{cue => <Caption cue={cue} />}</If>
    <If when={showNext() && !waiting() && now() ? next() : null}>{cue =>
      <View class="w-full items-center" style={{ marginTop: Math.min(22, Math.max(10, Math.round(height() * 0.04))) }}>
        <Caption cue={cue} preview />
      </View>
    }</If>
  </View>;
}
