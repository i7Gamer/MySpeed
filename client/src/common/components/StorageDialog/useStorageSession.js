import {useContext, useLayoutEffect} from "react";
import {NodeContext} from "@/common/contexts/Node";
import {LOCAL_NODE} from "@/common/contexts/Node/nodeSelection";
import {useDialogSession} from "@/common/hooks/useDialogSession";

// A different tab can change the shared preference without changing the
// instance shown here. Keep even local explicit: undefined would reread it.
export const useStorageSession = (open = true) => {
    const node = Number(useContext(NodeContext)?.[2] ?? LOCAL_NODE);
    const session = useDialogSession(open, node);
    useLayoutEffect(() => {
        const controller = new AbortController();
        session.signal = controller.signal;
        return () => controller.abort();
    }, [session]);
    return session;
};
