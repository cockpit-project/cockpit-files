/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2023 Red Hat, Inc.
 */

import React, { useCallback, useEffect, useMemo, useState, useRef } from "react";

import { Content, ContentVariants } from "@patternfly/react-core/dist/esm/components/Content";
import { Divider } from "@patternfly/react-core/dist/esm/components/Divider";
import { MenuItem, MenuList } from "@patternfly/react-core/dist/esm/components/Menu";
import { Spinner } from "@patternfly/react-core/dist/esm/components/Spinner";
import { Tooltip } from "@patternfly/react-core/dist/esm/components/Tooltip";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { FolderIcon, SearchIcon } from '@patternfly/react-icons';
import { SortByDirection, Table, Thead, Tr, Th, Tbody, Td } from '@patternfly/react-table';

import cockpit from "cockpit";
import { ContextMenu } from "cockpit-components-context-menu";
import { EmptyStatePanel } from "cockpit-components-empty-state";
import { dirname } from "cockpit-path.ts";
import { useDialogs } from "dialogs";
import * as timeformat from "timeformat";

import { get_permissions, permissionShortStr, testIsAppleDevice, useFilesContext } from "./common.ts";
import type { ClipboardInfo, FolderFileInfo } from "./common.ts";
import { confirm_delete } from "./dialogs/delete.tsx";
import { show_create_directory_dialog } from "./dialogs/mkdir.tsx";
import { show_rename_dialog } from "./dialogs/rename.tsx";
import { Sort, filterColumnMapping, filterColumns } from "./header.tsx";
import { get_menu_items, pasteFromClipboard } from "./menu.tsx";
import "./files-card-body.css";

const _ = cockpit.gettext;

function compare(sortBy: Sort): (a: FolderFileInfo, b: FolderFileInfo) => number {
    const dir_sort = (a: FolderFileInfo, b: FolderFileInfo) => Number(b.to === "dir") - Number(a.to === "dir");
    const name_sort = (a: FolderFileInfo, b: FolderFileInfo) => a.name.localeCompare(b.name);
    const owner_sort = (a: string | number | undefined, b: string | number | undefined) => {
        if (a === undefined || b === undefined) {
            return 0;
        }
        if (typeof a === "string" && typeof b === "string") {
            return a.localeCompare(b);
        } else if (typeof a === "string" && typeof b === "number") {
            // Sort numbers after known names
            return -1;
        } else if (typeof a === "number" && typeof b === "string") {
            // Sort numbers after known names
            return 1;
        } else if (typeof a === "number" && typeof b === "number") {
            return a - b;
        }
    };

    // treat non-regular files and infos with missing 'size' field as having size of zero
    const size = (a: FolderFileInfo) => (a.type === "reg" && a.size) || 0;
    const mtime = (a: FolderFileInfo) => a.mtime || 0; // fallbak for missing .mtime field
    // mask special bits when sorting
    const perms = (a: FolderFileInfo) => a.mode ? (a.mode & (~(0b111 << 9))) : 0;

    switch (sortBy) {
    case Sort.az:
        return (a, b) => dir_sort(a, b) || name_sort(a, b);
    case Sort.za:
        return (a, b) => dir_sort(a, b) || name_sort(b, a);
    case Sort.first_modified:
        return (a, b) => dir_sort(a, b) || (mtime(a) - mtime(b)) || name_sort(a, b);
    case Sort.last_modified:
        return (a, b) => dir_sort(a, b) || (mtime(b) - mtime(a)) || name_sort(a, b);
    case Sort.largest_size:
        return (a, b) => dir_sort(a, b) || (size(b) - size(a)) || name_sort(a, b);
    case Sort.smallest_size:
        return (a, b) => dir_sort(a, b) || (size(a) - size(b)) || name_sort(a, b);
    case Sort.most_permissive:
        return (a, b) => dir_sort(a, b) || (perms(b) - perms(a)) || name_sort(a, b);
    case Sort.least_permissive:
        return (a, b) => dir_sort(a, b) || (perms(a) - perms(b)) || name_sort(a, b);
    case Sort.owner_asc:
        return (a, b) => dir_sort(a, b) || owner_sort(a.user, b.user) ||
                owner_sort(a.group, b.group) || name_sort(a, b);
    case Sort.owner_desc:
        return (a, b) => dir_sort(a, b) || owner_sort(b.user, a.user) ||
                owner_sort(b.group, a.group) || name_sort(b, a);
    }
}

const ContextMenuItems = ({ path, selected, setSelected, clipboard, setClipboard } : {
    path: string,
    selected: FolderFileInfo[], setSelected: React.Dispatch<React.SetStateAction<FolderFileInfo[]>>,
    clipboard: ClipboardInfo, setClipboard: React.Dispatch<React.SetStateAction<ClipboardInfo>>,
}) => {
    const dialogs = useDialogs();
    const { addAlert, cwdInfo } = useFilesContext();
    const menuItems = get_menu_items(
        path, selected, setSelected, clipboard, setClipboard, cwdInfo, addAlert, dialogs
    );

    return (
        <MenuList>
            {menuItems.map((item, i) =>
                item.type !== 'divider'
                    ? (
                        <MenuItem
                          key={item.id}
                          className={"context-menu-option " + (item.className || '')}
                          isDisabled={item.isDisabled || false}
                          onClick={item.onClick}
                        >
                            <div className="context-menu-name">{item.title}</div>
                        </MenuItem>
                    )
                    : <Divider key={i} />)}
        </MenuList>
    );
};

export const FilesCardBody = ({
    currentFilter,
    setCurrentFilter,
    files,
    isGrid,
    path,
    selected,
    setSelected,
    sortBy,
    setSortBy,
    loadingFiles,
    clipboard,
    setClipboard,
    showHidden,
    setShowHidden,
} : {
    currentFilter: string,
    setCurrentFilter: React.Dispatch<React.SetStateAction<string>>,
    files: FolderFileInfo[],
    isGrid: boolean,
    path: string,
    selected: FolderFileInfo[], setSelected: React.Dispatch<React.SetStateAction<FolderFileInfo[]>>,
    sortBy: Sort, setSortBy: React.Dispatch<React.SetStateAction<Sort>>,
    loadingFiles: boolean,
    clipboard: ClipboardInfo, setClipboard: React.Dispatch<React.SetStateAction<ClipboardInfo>>,
    showHidden: boolean,
    setShowHidden: React.Dispatch<React.SetStateAction<boolean>>,
}) => {
    const [boxPerRow, setBoxPerRow] = useState(0);
    const dialogs = useDialogs();
    const { addAlert, cwdInfo } = useFilesContext();

    const sortedFiles = useMemo(() => {
        return files
                .filter(file => showHidden ? true : !file.name.startsWith("."))
                .filter(file => file.name.toLowerCase().includes(currentFilter.toLowerCase()))
                .sort(compare(sortBy));
    }, [files, showHidden, currentFilter, sortBy]);
    const hiddenFilesCount = useMemo(() => {
        return files.filter(file => file.name.startsWith(".")).length;
    }, [files]);
    const isMounted = useRef<boolean>();
    const folderViewRef = useRef<HTMLDivElement>(null);
    const selectionAnchorRef = useRef<string | null>(null);

    function calculateBoxPerRow () {
        const boxes = document.querySelectorAll(".fileview tbody > tr") as NodeListOf<HTMLElement>;
        if (boxes.length > 1) {
            let i = 0;
            const total = boxes.length;
            const firstOffset = boxes[0].offsetTop;
            while (++i < total && boxes[i].offsetTop === firstOffset);
            setBoxPerRow(i);
        }
    }

    const onDoubleClickNavigate = useCallback((file: FolderFileInfo) => {
        const newPath = path + file.name;
        if (file.to === "dir") {
            cockpit.location.go("/", { path: encodeURIComponent(newPath) });
        }
    }, [path]);

    const goUpOneDir = useCallback(() => {
        if (path !== "/") {
            const newPath = dirname(path);
            cockpit.location.go("/", { path: encodeURIComponent(newPath) });
        }
    }, [path]);

    useEffect(() => {
        calculateBoxPerRow();
        window.onresize = calculateBoxPerRow;
        return () => {
            window.onresize = null;
        };
    });

    useEffect(() => {
        selectionAnchorRef.current = null;
    }, [path]);

    useEffect(() => {
        let folderViewElem: HTMLDivElement | null = null;
        const isApple = testIsAppleDevice();

        const resetSelected = (e: MouseEvent) => {
            if ((e.target instanceof HTMLElement)) {
                if (e.target.id === "folder-view" || e.target.id === "files-card-parent" ||
                  (e.target.parentElement && e.target.parentElement.id === "folder-view")) {
                    if (selected.length !== 0) {
                        setSelected([]);
                        selectionAnchorRef.current = null;
                    }
                }
            }
        };

        const handleDoubleClick = (ev: MouseEvent) => {
            ev.preventDefault();
            const name = getFilenameForEvent(ev);
            const file = sortedFiles?.find(file => file.name === name);
            if (!file)
                return null;
            if (!file) {
                resetSelected(ev);
                return;
            }

            onDoubleClickNavigate(file);
        };

        const handleClick = (ev: MouseEvent) => {
            ev.preventDefault();
            const name = getFilenameForEvent(ev);
            const file = sortedFiles?.find(file => file.name === name);
            if (!file) {
                resetSelected(ev);
                return;
            }

            if (ev.detail > 1) {
                onDoubleClickNavigate(file);
            } else if (ev.shiftKey) {
                setSelected(s => {
                    const clickedIdx = sortedFiles.findIndex(f => f.name === file.name);

                    let anchorIdx = 0;
                    if (s.length > 0) {
                        const anchorName = selectionAnchorRef.current ?? s[0].name;
                        // anchor filtered out: fall back to the top
                        anchorIdx = Math.max(sortedFiles.findIndex(f => f.name === anchorName), 0);
                    }

                    selectionAnchorRef.current = sortedFiles[anchorIdx].name;

                    const start = Math.min(anchorIdx, clickedIdx);
                    const end = Math.max(anchorIdx, clickedIdx);
                    const range = sortedFiles.slice(start, end + 1);

                    if (ev.ctrlKey) {
                        // Follow Nautilus (GNOME Files): when the anchor is selected (or nothing
                        // is selected) add the range to the selection, otherwise remove it.
                        if (s.length === 0 || s.some(f => f.name === sortedFiles[anchorIdx].name)) {
                            return [...s, ...range.filter(r => !s.some(f => f.name === r.name))];
                        } else {
                            return s.filter(f => !range.some(r => r.name === f.name));
                        }
                    } else {
                        return range;
                    }
                });
            } else {
                selectionAnchorRef.current = file.name;

                if (!ev.ctrlKey) {
                    setSelected([file]);
                } else {
                    setSelected(s => {
                        if (!s.find(f => f.name === file.name)) {
                            return [...s, file];
                        } else {
                            return s.filter(f => f.name !== file.name);
                        }
                    });
                }
            }
        };

        const handleAuxClick = (ev: MouseEvent) => {
            const name = getFilenameForEvent(ev);
            const file = sortedFiles?.find(file => file.name === name);

            if (ev.button === 1 && file?.to !== "dir") {
                ev.preventDefault();
            }
        };

        const handleContextMenu = (event: MouseEvent) => {
            const name = getFilenameForEvent(event);
            if (name !== null && selected.length > 1) {
                return;
            }

            const sel = sortedFiles?.find(file => file.name === name);
            if (sel) {
                selectionAnchorRef.current = sel.name;
                setSelected([sel]);
            } else {
                selectionAnchorRef.current = null;
                setSelected([]);
            }
        };

        const hasNoModifiers = (event: KeyboardEvent) => {
            return !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
        };

        const dirNavigationModifiers = (e: KeyboardEvent) => {
            if (isApple) {
                // use both meta and alt key on apple devices to support external non-apple keyboards
                return !e.ctrlKey && !e.shiftKey && (e.altKey || e.metaKey);
            } else {
                return !e.ctrlKey && !e.shiftKey && e.altKey && !e.metaKey;
            }
        };

        // Modifiers used for copy, paste and select all shortcuts
        const editingModifiers = (e: KeyboardEvent) => {
            // Keep standard text editing behavior by excluding input fields
            if (e.target instanceof HTMLInputElement) {
                return false;
            }

            if (isApple) {
                // use both meta and ctrl key on apple devices to support external non-apple keyboards
                return !e.shiftKey && !e.altKey && (e.ctrlKey || e.metaKey);
            } else {
                return !e.shiftKey && !e.altKey && e.ctrlKey && !e.metaKey;
            }
        };

        const selectIndex = (idx: number) => {
            selectionAnchorRef.current = sortedFiles[idx].name;
            return [sortedFiles[idx]];
        };

        const onKeyboardNav = (e: KeyboardEvent) => {
            switch (e.key) {
            case "ArrowRight":
                if (hasNoModifiers(e) && sortedFiles.length > 0) {
                    setSelected(_selected => {
                        const firstSelectedName = _selected?.[0]?.name;
                        const selectedIdx = sortedFiles?.findIndex(file => file.name === firstSelectedName);
                        const newIdx = selectedIdx < sortedFiles.length - 1
                            ? selectedIdx + 1
                            : 0;

                        return selectIndex(newIdx);
                    });
                }
                break;

            case "ArrowLeft":
                if (hasNoModifiers(e) && sortedFiles.length > 0) {
                    setSelected(_selected => {
                        const firstSelectedName = _selected?.[0]?.name;
                        const selectedIdx = sortedFiles?.findIndex(file => file.name === firstSelectedName);
                        const newIdx = selectedIdx > 0
                            ? selectedIdx - 1
                            : sortedFiles.length - 1;

                        return selectIndex(newIdx);
                    });
                }
                break;

            case "ArrowUp":
                if (dirNavigationModifiers(e)) {
                    goUpOneDir();
                } else if (hasNoModifiers(e) && sortedFiles.length > 0) {
                    setSelected(_selected => {
                        const firstSelectedName = _selected?.[0]?.name;
                        const selectedIdx = sortedFiles?.findIndex(file => file.name === firstSelectedName);
                        const newIdx = Math.max(selectedIdx - boxPerRow, 0);

                        return selectIndex(newIdx);
                    });
                    e.preventDefault();
                }
                break;

            case "ArrowDown":
                if (selected.length === 1 && dirNavigationModifiers(e)) {
                    onDoubleClickNavigate(selected[0]);
                } else if (hasNoModifiers(e) && sortedFiles.length > 0) {
                    setSelected(_selected => {
                        const firstSelectedName = _selected?.[0]?.name;
                        const selectedIdx = sortedFiles?.findIndex(file => file.name === firstSelectedName);
                        const newIdx = Math.min(selectedIdx + boxPerRow, sortedFiles.length - 1);

                        return selectIndex(newIdx);
                    });
                    e.preventDefault();
                }
                break;

            case "Enter":
                if (hasNoModifiers(e) && selected.length === 1) {
                    onDoubleClickNavigate(selected[0]);
                }
                break;

            case "Delete":
                if (hasNoModifiers(e) && selected.length !== 0) {
                    confirm_delete(dialogs, path, selected, setSelected);
                }
                break;

            case "F2":
                if (hasNoModifiers(e) && selected.length === 1) {
                    show_rename_dialog(dialogs, path, selected[0]);
                }
                break;

            case "a":
                if (editingModifiers(e)) {
                    e.preventDefault();
                    setSelected(sortedFiles);
                }
                break;

            case "c":
                if (editingModifiers(e)) {
                    e.preventDefault();
                    setClipboard({ path, files: selected });
                }
                break;

            case "v":
                if (editingModifiers(e) && clipboard.files.length > 0) {
                    e.preventDefault();
                    pasteFromClipboard(clipboard, cwdInfo, path, dialogs, addAlert);
                }
                break;

            case "N":
                if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
                    e.preventDefault();
                    show_create_directory_dialog(dialogs, path);
                }
                break;

            default:
                break;
            }
        };

        if (folderViewRef.current) {
            folderViewElem = folderViewRef.current;
            folderViewElem.addEventListener("click", handleClick);
            folderViewElem.addEventListener("dblclick", handleDoubleClick);
            folderViewElem.addEventListener("contextmenu", handleContextMenu);
            folderViewElem.addEventListener("auxclick", handleAuxClick);
        }

        if (!isMounted.current && !dialogs.isActive()) {
            isMounted.current = true;
            document.addEventListener("keydown", onKeyboardNav);
        }
        if (dialogs.isActive())
            document.removeEventListener("keydown", onKeyboardNav);
        return () => {
            isMounted.current = false;
            document.removeEventListener("keydown", onKeyboardNav);
            if (folderViewElem) {
                folderViewElem.removeEventListener("click", handleClick);
                folderViewElem.removeEventListener("dblclick", handleDoubleClick);
                folderViewElem.removeEventListener("contextmenu", handleContextMenu);
                folderViewElem.removeEventListener("auxclick", handleAuxClick);
            }
        };
    }, [
        setSelected,
        sortedFiles,
        boxPerRow,
        selected,
        onDoubleClickNavigate,
        dialogs,
        goUpOneDir,
        path,
        addAlert,
        cwdInfo,
        clipboard,
        setClipboard,
    ]);

    // Generic event handler to look up the corresponding `data-item` for a click event when
    // a user clicks in the folder view. We use three event listeners (click,
    // doubleclick and rightclick) instead of having three event listeners per
    // item in the folder view. Having a lot of event listeners hurts
    // performance, this does require us to walk up the DOM until we find the
    // required `data-item` but this is a fairly trivial at the benefit of the
    // performance gains.
    const getFilenameForEvent = (event: Event) => {
        let data_item = null;
        let elem = event.target as HTMLElement;
        // Limit iterating to ten parents
        for (let i = 0; i < 10; i++) {
            data_item = elem.getAttribute("data-item");
            if (data_item)
                break;

            if (elem.parentElement)
                elem = elem.parentElement;
            else
                break;
        }

        return data_item;
    };

    if (loadingFiles)
        return (
            <Flex justifyContent={{ default: "justifyContentCenter" }}>
                <Spinner />
            </Flex>
        );

    const files_parent_id = "files-card-parent";
    const contextMenu = (
        <ContextMenu parentId={files_parent_id}>
            <ContextMenuItems
              path={path}
              selected={selected}
              setSelected={setSelected}
              clipboard={clipboard}
              setClipboard={setClipboard}
            />
        </ContextMenu>
    );

    const sortColumn = (columnIndex: number) => ({
        sortBy: {
            index: filterColumnMapping[sortBy][0],
            direction: filterColumnMapping[sortBy][1],
        },
        onSort: (_event: unknown, index: number, direction: SortByDirection) => {
            setSortBy(filterColumns[index][direction].itemId);
        },
        columnIndex,
    });

    return (
        <div
          id={files_parent_id}
          className="fileview-wrapper"
          ref={folderViewRef}
        >
            {contextMenu}
            {sortedFiles.length === 0 && currentFilter &&
                <EmptyStatePanel
                  icon={SearchIcon}
                  title={_("No matching results")}
                  action={_("Clear filter")}
                  onAction={() => setCurrentFilter("")}
                  actionVariant="link"
                />}
            {sortedFiles.length === 0 && !currentFilter &&
                <EmptyStatePanel
                  icon={FolderIcon}
                  title={_("Directory is empty")}
                  paragraph={hiddenFilesCount === 0
                      ? null
                      : cockpit.format(
                          cockpit.ngettext(
                              "$0 item is hidden", "$0 items are hidden", hiddenFilesCount
                          ), hiddenFilesCount
                      )}
                  action={hiddenFilesCount === 0 ? null : _("Show hidden items")}
                  onAction={() => setShowHidden(true)}
                  actionVariant="link"
                />}
            {sortedFiles.length !== 0 &&
                <Table
                  id="folder-view"
                  className={`pf-m-no-border-rows fileview ${isGrid ? 'view-grid' : 'view-details'}`}
                  variant="compact"
                >
                    <Thead>
                        <Tr>
                            <Th sort={sortColumn(0)} className="col-name">{_("Name")}</Th>
                            <Th sort={sortColumn(1)} className="col-size">{_("Size")}</Th>
                            <Th
                              sort={sortColumn(2)} className="col-date"
                              modifier="nowrap"
                            >{_("Modified")}
                            </Th>
                            <Th
                              sort={sortColumn(3)} className="col-owner"
                              modifier="nowrap"
                            >{_("Owner")}
                            </Th>
                            <Th
                              sort={sortColumn(4)} className="col-perms"
                              modifier="nowrap"
                            >{_("Permissions")}
                            </Th>
                        </Tr>
                    </Thead>
                    <Tbody>
                        {sortedFiles.map((file, rowIndex) =>
                            <Row
                              key={rowIndex}
                              file={file}
                              path={path}
                              isSelected={selected.some(s => s.name === file.name)}
                            />)}
                    </Tbody>
                </Table>}
        </div>
    );
};

const getFileType = (file: FolderFileInfo) => {
    if (file.to === "dir") {
        return "folder";
    } else if (file.category?.class) {
        return file.category.class;
    } else {
        return "file";
    }
};

const getFileLabel = (file: FolderFileInfo) => {
    if (file.to === "dir") {
        return _("Folder");
    } else {
        return _("File");
    }
};

const FilePermissions = ({ file } : {
    file: FolderFileInfo,
}) => {
    const mode = file.mode;
    if (mode === undefined) {
        return null;
    }
    const permsGroups = [_("Owner"), _("Group"), _("Others")];
    const tooltip = (
        <dl className="permissions-tooltip-text">
            {permsGroups.map((permGroup, i) => {
                return (
                    <React.Fragment key={file.name + "-" + permGroup}>
                        <dt>{permGroup + ":"}</dt>
                        <dd>{get_permissions(mode >> (6 - 3 * i)).toLowerCase()}</dd>
                    </React.Fragment>
                );
            })}
        </dl>
    );

    return (
        <Tooltip content={tooltip}>
            <Content component={ContentVariants.pre}>{permissionShortStr(mode)}</Content>
        </Tooltip>
    );
};

const FileOwnership = ({ file } : { file: FolderFileInfo, }) => {
    const ownerText = (file.user === file.group)
        ? file.user
        : `${file.user}:${file.group}`;

    return (
        <Content>
            <Content component="p">
                {ownerText}
            </Content>
        </Content>
    );
};

// Memoize the Item component as rendering thousands of them on each render of parent component is costly.
const Row = React.memo(function Item({ file, path, isSelected } : {
    file: FolderFileInfo,
    path: string,
    isSelected: boolean
}) {
    const fileType = getFileType(file);
    const fileTypeLabel = getFileLabel(file);
    let className = fileType;
    if (isSelected)
        className += " row-selected";
    if (file.type === "lnk")
        className += " symlink";
    const filePath = (file.type === "dir" &&
        `${cockpit.transport.origin}/files#/?path=${encodeURIComponent([path, file.name].join("/"))}`) || "#";

    return (
        <Tr
          className={className}
          data-item={file.name}
        >
            <Td
              className="item-name"
              dataLabel={fileTypeLabel}
            >
                <a href={filePath}>{file.name}</a>
            </Td>
            <Td
              className="item-size pf-v6-m-tabular-nums"
              dataLabel={_("Size")}
              data-ouia-component-id="size"
            >
                {file.type === 'reg' && cockpit.format_bytes(file.size)}
            </Td>
            <Td
              className="item-date pf-v6-m-tabular-nums"
              dataLabel={_("Modified")}
              data-ouia-component-id="date"
              modifier="nowrap"
            >
                {file.mtime ? timeformat.dateTime(file.mtime * 1000) : null}
            </Td>
            <Td
              className="item-owner"
              dataLabel={_("Owner")}
              modifier="nowrap"
            >
                <FileOwnership file={file} />
            </Td>
            <Td
              className="item-perms"
              dataLabel={_("Permissions")}
              modifier="nowrap"
            >
                <FilePermissions file={file} />
            </Td>
        </Tr>
    );
});
