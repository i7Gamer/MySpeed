import {useContext, useLayoutEffect} from "react";
import {NodeContext} from "@/common/contexts/Node";
import {LOCAL_NODE} from "@/common/contexts/Node/nodeSelection";
import {useDialogSession} from "@/common/hooks/useDialogSession";

// A different tab can change the shared preference without changing the
// instance shown here. Keep even local explicit: undefined would reread it.
export const useStorageSession = (open = true, subscribeToClosing) => {
    const node = Number(useContext(NodeContext)?.[2] ?? LOCAL_NODE);
    const session = useDialogSession(open, node);
    useLayoutEffect(() => {
        const controller = new AbortController();
        session.signal = controller.signal;
        // The dialog stays mounted until its fade ends. Fence callbacks now.
        const unsubscribe = subscribeToClosing?.(() => {
            session.active = false;
            controller.abort();
        });
        return () => {
            unsubscribe?.();
            controller.abort();
        };
    }, [session, subscribeToClosing]);
    return session;
};
