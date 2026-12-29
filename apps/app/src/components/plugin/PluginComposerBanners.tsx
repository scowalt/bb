import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { isPromptDraftEmpty } from "@bb/client-core";
import { observeSharedResize } from "@bb/shared-ui/lib/shared-resize-observer";
import {
  PROMPT_STACK_TRACK_CLASS,
  PromptStackCard,
} from "@/components/promptbox/banner/PromptStackCard";
import { subscribeComposerSubmitted } from "@/lib/composer-submissions";
import { useResolvedComposerBanners } from "./composer-slot-hooks";
import { PluginSlotMount } from "./PluginSlotMount";
import {
  composerScopeIdentity,
  composerViewDraft,
  PluginComposerHostProvider,
  type ComposerDraftSource,
  useComposerDraftSelector,
  useOptionalPluginComposerStaticView,
  usePluginComposerHost,
} from "./plugin-composer-host";

const BANNER_RECONNECT_GRACE_MS = 350;

function FollowUpBannerRow({
  children,
  draft,
  bare,
  onTouchFocus,
}: {
  children: ReactNode;
  draft: ComposerDraftSource;
  bare: boolean;
  onTouchFocus?: () => void;
}) {
  const scope = useOptionalPluginComposerStaticView()?.scope;
  const empty = useComposerDraftSelector(draft, isPromptDraftEmpty);
  const blank = useComposerDraftSelector(
    draft,
    (value) => composerViewDraft(value).isEmpty,
  );
  const host = usePluginComposerHost();
  const bannerHost = useMemo(() => {
    if (!host || !onTouchFocus || !blank) return host;
    return {
      ...host,
      focus() {
        if (
          navigator.userActivation?.isActive &&
          draft.getCurrent().text.trim()
        ) {
          onTouchFocus();
        } else {
          host.focus();
        }
      },
    };
  }, [blank, draft, host, onTouchFocus]);
  const row = useRef<HTMLDivElement>(null);
  const visible = useRef<DOMRect | null>(null);

  useLayoutEffect(() => {
    const element = row.current;
    if (!element || !scope) return;
    const read = () => element.getBoundingClientRect();
    const release = () => {
      visible.current = null;
      element.style.display = "";
      element.style.minHeight = "";
    };
    const reserved = visible.current;
    const hold = (height: number) => {
      element.style.display = "grid";
      element.style.minHeight = `${height}px`;
    };
    if (empty) {
      const reconnecting = reserved?.height && !element.style.minHeight;
      release();
      let frame: number | undefined;
      let timer: number | undefined;
      if (reconnecting) {
        hold(reserved.height);
        visible.current = reserved;
        frame = requestAnimationFrame(() => {
          timer = window.setTimeout(() => {
            release();
            visible.current = read();
          }, BANNER_RECONNECT_GRACE_MS);
        });
      } else {
        visible.current = read();
      }
      const stop = observeSharedResize(element, {
        read,
        write: (size) => {
          if (!element.style.minHeight) visible.current = size;
        },
      });
      return () => {
        stop();
        if (frame !== undefined) cancelAnimationFrame(frame);
        window.clearTimeout(timer);
        element.style.display = "";
        element.style.minHeight = "";
      };
    }
    if (!reserved?.height) return;
    if (!element.style.minHeight && read().height) {
      visible.current = null;
      return;
    }
    hold(reserved.height);
    const unsubscribe = subscribeComposerSubmitted(scope, release);
    const stop = observeSharedResize(element, {
      read: () => element.getBoundingClientRect().width,
      write: (width) => {
        if (width && width !== reserved.width) release();
      },
    });
    return () => {
      unsubscribe();
      stop();
    };
  }, [empty, scope]);

  return (
    <div
      ref={row}
      className={`grid gap-2 ${PROMPT_STACK_TRACK_CLASS} ${bare ? "empty:hidden" : "has-[>:empty]:hidden"}`}
    >
      <PluginComposerHostProvider value={bannerHost}>
        {children}
      </PluginComposerHostProvider>
    </div>
  );
}

export function ComposerBannersSlot({
  children,
  ownerPlacement = "after",
  reserveOnInput,
  onTouchFocus,
}: {
  children?: ReactNode;
  ownerPlacement?: "before" | "after";
  reserveOnInput?: ComposerDraftSource;
  onTouchFocus?: () => void;
}) {
  const view = useOptionalPluginComposerStaticView();
  const banners = useResolvedComposerBanners(view?.scope.kind ?? null);
  const scopeKey =
    view === undefined ? null : composerScopeIdentity(view.scope);
  const pluginRows = useMemo(
    () =>
      banners.map(({ key, pluginId, customizationId, banner }) => {
        const slotId = `${customizationId}/${banner.id}`;
        const content =
          banner.chrome === "bare" ? (
            <banner.component />
          ) : (
            <PromptStackCard ariaLabel={pluginId} className="empty:hidden">
              <banner.component />
            </PromptStackCard>
          );
        return (
          <PluginSlotMount
            key={`${key}/${scopeKey ?? "unbound"}`}
            pluginId={pluginId}
            slotKind="composerBanner"
            slotId={slotId}
            crashFallback={<></>}
          >
            {reserveOnInput ? (
              <FollowUpBannerRow
                draft={reserveOnInput}
                bare={banner.chrome === "bare"}
                onTouchFocus={onTouchFocus}
              >
                {content}
              </FollowUpBannerRow>
            ) : (
              content
            )}
          </PluginSlotMount>
        );
      }),
    [banners, onTouchFocus, reserveOnInput, scopeKey],
  );

  return (
    <>
      {ownerPlacement === "before" ? children : null}
      {pluginRows}
      {ownerPlacement === "after" ? children : null}
    </>
  );
}
