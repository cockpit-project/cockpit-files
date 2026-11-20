/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2024 Red Hat, Inc.
 */

import React from 'react';

import { Alert, AlertActionLink } from '@patternfly/react-core/dist/esm/components/Alert';
import { Button } from '@patternfly/react-core/dist/esm/components/Button';
import { Label } from '@patternfly/react-core/dist/esm/components/Label';
import {
    Modal, ModalBody, ModalFooter, ModalHeader, ModalVariant
} from '@patternfly/react-core/dist/esm/components/Modal';
import { TextArea } from '@patternfly/react-core/dist/esm/components/TextArea';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack';
import { TrashIcon } from '@patternfly/react-icons';
import { debounce } from "throttle-debounce";

import cockpit from 'cockpit';
import { EventEmitter } from 'cockpit/event.ts';
import { basename, dirname } from "cockpit-path";
import type { Dialogs, DialogResult } from 'dialogs';
import { fmt_to_fragments } from 'utils';

import type { FolderFileInfo } from '../common.ts';
import { downloadFile } from '../download.tsx';

import "./editor.css";

const _ = cockpit.gettext;

// 1MB
const MAX_EDITOR_FILE_SIZE = 1000000;

// Only allow code, text and unknown file types as we detect things by
// extensions, so not allowing unknown file types would disallow one
// from editing for example /etc/hostname
const EDITABLE_CATEGORY_CLASSES = ["code-file", "text-file", "file"];

export function can_open_in_editor(file: FolderFileInfo): boolean {
    return file.type === "reg" &&
        EDITABLE_CATEGORY_CLASSES.includes(file.category?.class || "") &&
        file.size !== undefined &&
        file.size < MAX_EDITOR_FILE_SIZE;
}

class EditorState {
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    error: any | null = null; // if there is an error to show
    modified: boolean = false; // if there are unsaved changes
    saving: boolean = false; // saving in progress?
    tag_at_load: string | null = null; // the one we loaded
    tag_now: string | null = null; // the one on disk
    basename: string = '';
    content: string = '';
    binary: boolean = false; // content looks binary
    writable: boolean = false;
}

/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
function translate_error(error: any) {
    if (error.problem === "not-found") {
        return _("The file has been removed on disk");
    } else if (error?.problem === 'change-conflict') {
        return _("The existing file changed unexpectedly");
    } else {
        return cockpit.message(error);
    }
}

// Binary = a NUL byte or undecodable UTF-8, the heuristic git uses for buffers.
function buffer_is_binary(bytes: Uint8Array): boolean {
    if (bytes.includes(0))
        return true;

    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return false;
    } catch {
        return true;
    }
}

function decode_text(bytes: Uint8Array): string {
    return new TextDecoder().decode(bytes);
}

class Editor extends EventEmitter<{ updated(state: EditorState): void }> {
    file: cockpit.FileHandle<Uint8Array>;
    state: EditorState;
    bytes: Uint8Array | null = null; // kept for "Open anyway"

    update(updates: Partial<EditorState>) {
        Object.assign(this.state, updates);
        this.emit('updated', { ...this.state });
    }

    modify(content: string) {
        this.update({ content, modified: true });
    }

    load_file() {
        // Can't do this async because we can't get the tag via await
        this.file.read()
                .then(((bytes: Uint8Array, tag: string) => {
                    this.bytes = bytes;
                    const binary = buffer_is_binary(bytes);
                    this.update({
                        content: binary ? "" : decode_text(bytes),
                        binary,
                        tag_now: tag,
                        tag_at_load: tag,
                        error: null
                    });
                }) as any /* eslint-disable-line @typescript-eslint/no-explicit-any */)
                .catch(error => this.update({ error }));
    }

    open_anyway() {
        if (this.bytes)
            this.update({ content: decode_text(this.bytes), binary: false });
    }

    constructor(filename: string) {
        super();
        this.file = cockpit.file(filename, { binary: true, max_read_size: MAX_EDITOR_FILE_SIZE, superuser: "try" });
        this.state = new EditorState();
        this.state.basename = basename(filename);

        this.load_file();

        cockpit.spawn(['test', '-w', filename], { superuser: "try" })
                .then(() => this.update({ writable: true }))
                .catch(() => this.update({ writable: false }));

        const handle_watch = debounce(500, (_content: Uint8Array | null, tag_now: string | null) => {
            this.update({ tag_now });
        });

        this.file.watch(handle_watch, { read: false });
    }

    async save() {
        if (!this.state.tag_now) {
            console.error("Unable to save as 'tag_now' is not initialised");
            return;
        }

        try {
            const content = this.state.content;
            const content_with_nl = content && !content.endsWith('\n') ? content + '\n' : content;

            this.update({ saving: true });
            const tag = await this.file.replace(new TextEncoder().encode(content_with_nl), this.state.tag_now);
            this.update({ saving: false, modified: false, tag_now: tag, tag_at_load: tag });
        } catch (exc: any /* eslint-disable-line @typescript-eslint/no-explicit-any */) {
            this.update({ error: exc, saving: false });
        }
    }

    close() {
        this.file.close();
    }
}

export const EditFileModal = ({ dialogResult, editor, path } : {
    dialogResult: DialogResult<void>,
    editor: Editor,
    path: string,
}) => {
    const [last_tag, setLastTag] = React.useState<string | null>(null);
    const [state, setState] = React.useState(editor.state);
    const [promptDiscardChanges, setPromptDiscardChanges] = React.useState(false);
    // Download deferred until the dialog really closes
    const downloadAfterClose = React.useRef(false);

    React.useEffect(() => {
        editor.on("updated", (state) => {
            setState(state);
        });
    }, [editor]);

    const { modified } = state;
    React.useEffect(() => {
        const before_unload = (event: BeforeUnloadEvent) => {
            event.preventDefault();

            // Included for legacy support, e.g. Chrome/Edge < 119
            event.returnValue = true;
        };
        if (modified) {
            window.addEventListener('beforeunload', before_unload);
            return () => {
                window.removeEventListener('beforeunload', before_unload);
            };
        }
    }, [modified]);

    const closeEditor = React.useCallback(() => {
        const wantDownload = downloadAfterClose.current;
        downloadAfterClose.current = false;
        dialogResult.resolve();
        if (wantDownload)
            downloadFile(dirname(path), { name: state.basename });
    }, [dialogResult, path, state.basename]);

    const tryClose = React.useCallback(() => {
        if (state?.modified) {
            setTimeout(setPromptDiscardChanges, 0, true);
        } else {
            closeEditor();
        }
    }, [state, setPromptDiscardChanges, closeEditor]);

    const saveThenClose = React.useCallback(async () => {
        await editor.save();
        closeEditor();
    }, [editor, closeEditor]);

    const startDownload = React.useCallback(() => {
        downloadAfterClose.current = true;
        if (state?.modified)
            setTimeout(setPromptDiscardChanges, 0, true);
        else
            closeEditor();
    }, [state, setPromptDiscardChanges, closeEditor]);

    const downloadAndClose = React.useCallback(() => {
        dialogResult.resolve();
        downloadFile(dirname(path), { name: state.basename });
    }, [dialogResult, path, state.basename]);

    React.useEffect(() => {
        const onKeyDown = promptDiscardChanges
            ? function (event: KeyboardEvent) {
                if (event.key === "Enter" || ((event.ctrlKey || event.metaKey) && ["s", "S"].includes(event.key))) {
                    event.preventDefault();
                    saveThenClose();
                }
            }
            : function (event: KeyboardEvent) {
                if ((event.ctrlKey || event.metaKey) && ["s", "S"].includes(event.key)) {
                    event.preventDefault();
                    if (!editor.state.binary)
                        editor.save();
                }
            };

        window.addEventListener('keydown', onKeyDown);

        return () => {
            window.removeEventListener('keydown', onKeyDown);
        };
    }, [editor, promptDiscardChanges, dialogResult, saveThenClose]);

    const boldBasename = (<b className="ct-heading-font-weight">{state.basename}</b>);
    /* Translators: This is the title of a modal dialog.  $0 represents a filename. */
    let title = <>{fmt_to_fragments(state?.writable ? _("Edit $0") : _("View $0"), boldBasename)}</>;
    if (!state.writable) {
        title = (<>{title}<Label className="file-editor-title-label" variant="filled">{_("Read-only")}</Label></>);
    }

    // File has changed on disk while editing.
    const change_conflict = state.tag_now !== state.tag_at_load;
    const file_removed = state.tag_now === "-";

    return (
        <>
            <Modal
              position="top"
              isOpen
              onClose={() => tryClose()}
              variant={ModalVariant.large}
              className={`file-editor-modal ${modified ? 'is-modified' : ''}`}
            >
                <ModalHeader title={title} />
                <ModalBody>
                    <Stack>
                        {state.tag_now === state.tag_at_load && state.error !== null &&
                        <Alert
                          className="file-editor-alert"
                          variant="danger"
                          title={translate_error(state.error)}
                          isInline
                        />}
                        {state.tag_now !== state.tag_at_load && last_tag !== state.tag_now &&
                        <Alert
                          className="file-editor-alert"
                          isInline
                          variant="warning"
                          title={file_removed
                              ? _("The file has been removed on disk")
                              : _("The file has changed on disk")}
                          actionLinks={
                              <>
                                  {!file_removed &&
                                  <AlertActionLink onClick={() => editor.load_file()}>
                                      {_("Reload")}
                                  </AlertActionLink>}
                                  <AlertActionLink onClick={() => setLastTag(state.tag_now)}>
                                      {_("Ignore")}
                                  </AlertActionLink>
                              </>
                          }
                        />}
                        {state.binary &&
                        <Alert
                          className="file-editor-alert"
                          variant="warning"
                          isInline
                          title={_("This doesn't appear to be a text file")}
                        >
                            {fmt_to_fragments(
                                /* Translators: $0 represents a filename */
                                _("Editing $0 in the text editor may damage its contents. Open anyway?"),
                                boldBasename
                            )}
                        </Alert>}
                        {!state.binary &&
                        <TextArea
                          id="editor-text-area"
                          className="file-editor"
                          isDisabled={!state.writable}
                          value={state.content}
                          onChange={(_ev, content) => editor.modify(content)}
                        />}
                    </Stack>
                </ModalBody>
                <ModalFooter>
                    {state.binary &&
                    <>
                        <Button
                          ouiaId="open-anyway"
                          variant="warning"
                          onClick={() => editor.open_anyway()}
                        >
                            {_("Open anyway")}
                        </Button>
                        <Button
                          ouiaId="download-file"
                          variant="secondary"
                          onClick={downloadAndClose}
                        >
                            {_("Download")}
                        </Button>
                        <Button variant="link" onClick={() => tryClose()}>{_("Cancel")}</Button>
                    </>}
                    {!state.binary &&
                    <>
                        {change_conflict && !file_removed &&
                        <Button
                          variant="warning"
                          onClick={() => editor.save()}
                        >
                            {_("Overwrite")}
                        </Button>}
                        {state?.writable && (!change_conflict || file_removed) &&
                        <Button
                          ouiaId="save-file"
                          variant="primary"
                          isDisabled={
                              !editor ||
                                state.saving ||
                                !modified ||
                                !state.writable
                          }
                          onClick={() => editor.save()}
                        >
                            {_("Save")}
                        </Button>}
                        <Button
                          ouiaId="download-file"
                          variant="secondary"
                          onClick={startDownload}
                        >
                            {_("Download")}
                        </Button>
                        <Button
                          ouiaId="cancel-save" variant={state.writable ? "link" : "secondary"}
                          onClick={() => tryClose()}
                        >
                            {modified ? _("Cancel") : _("Close")}
                        </Button>
                    </>}
                </ModalFooter>
            </Modal>

            <Modal
              id="file-editor-prompt-modal"
              variant={ModalVariant.small}
              isOpen={promptDiscardChanges}
              onClose={() => {
                  downloadAfterClose.current = false;
                  setTimeout(setPromptDiscardChanges, 0, false);
              }}
            >
                <ModalHeader titleIconVariant={TrashIcon} title={_("Save changes?")} />
                <ModalBody id="file-editor-prompt-modal-body">
                    {(change_conflict || file_removed) &&
                    <>
                        <Alert
                          className="file-editor-alert"
                          isInline
                          variant="warning"
                          title={file_removed
                              ? _("The file was deleted after it was opened, saving will recreate it.")
                              : _("The file has changed on disk between when it was opened and now")}
                        />
                        <br />
                    </>}
                    {fmt_to_fragments(
                        _("$0 has unsaved changes and which will be permanently lost if discarded.")
                        , boldBasename
                    )}
                </ModalBody>
                <ModalFooter>
                    {change_conflict && !file_removed &&
                    <Button
                      ouiaId="prompt-override-changes"
                      variant="warning"
                      onClick={() => saveThenClose()}
                    >
                        {_("Overwrite")}
                    </Button>}
                    {state?.writable && (!change_conflict || file_removed) &&
                    <Button
                      ouiaId="prompt-save-changes"
                      variant="primary"
                      isDisabled={
                          !editor ||
                            state.saving ||
                            !state.modified ||
                            !state.writable
                      }
                      onClick={() => saveThenClose()}
                    >
                        {_("Save")}
                    </Button>}
                    <Button
                      ouiaId="prompt-discard-changes"
                      key="discard" variant="secondary"
                      isDanger isDisabled={state.saving}
                      onClick={closeEditor}
                    >
                        {_("Discard")}
                    </Button>
                    <Button
                      ouiaId="prompt-cancel-changes"
                      key="cancel" variant="link"
                      isDisabled={state.saving}
                      onClick={() => {
                          downloadAfterClose.current = false;
                          setPromptDiscardChanges(false);
                      }}
                    >
                        {_("Cancel")}
                    </Button>
                </ModalFooter>
            </Modal>
        </>
    );
};

export function edit_file(dialogs: Dialogs, path: string) {
    const editor = new Editor(path);
    dialogs.run(EditFileModal, { editor, path });
}
