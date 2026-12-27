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
  type ComposerDraftSource,
  useComposerDraftSelector,
  useOptionalPluginComposerStaticView,
} from "./plugin-composer-host";

function FollowUpBannerRow({
  children,
  draft,
  bare,
}: {
  children: ReactNode;
  draft: ComposerDraftSource;
  bare: boolean;
}) {
  const scope = useOptionalPluginComposerStaticView()?.scope;
  const empty = useComposerDraftSelector(draft, isPromptDraftEmpty);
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
    if (empty) {
      release();
      visible.current = read();
      return observeSharedResize(element, {
        read,
        write: (size) => {
          visible.current = size;
        },
      });
    }
    const reserved = visible.current;
    if (!reserved?.height) return;
    if (!element.style.minHeight && read().height) {
      visible.current = null;
      return;
    }
    element.style.display = "grid";
    element.style.minHeight = `${reserved.height}px`;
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
      {children}
    </div>
  );
}

export function ComposerBannersSlot({
  children,
  ownerPlacement = "after",
  reserveOnInput,
}: {
  children?: ReactNode;
  ownerPlacement?: "before" | "after";
  reserveOnInput?: ComposerDraftSource;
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
              >
                {content}
              </FollowUpBannerRow>
            ) : (
              content
            )}
          </PluginSlotMount>
        );
      }),
    [banners, reserveOnInput, scopeKey],
  );

  return (
    <>
      {ownerPlacement === "before" ? children : null}
      {pluginRows}
      {ownerPlacement === "after" ? children : null}
    </>
  );
}
