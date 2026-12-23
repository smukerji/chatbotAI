import { UploadProps, message, Progress } from "antd";
import Dragger from "antd/es/upload/Dragger";
import React, { useContext, useState, useRef, useEffect } from "react";
import "./source-upload.scss";
import { CreateBotContext } from "../../_helpers/client/Context/CreateBotContext";
import { useCookies } from "react-cookie";
import { processDocument } from "../../_helpers/client/pdf-split";

function SourceUpload({
  totalCharCount,
  filesCharCount,
  isPlanNotification,
}: any) {
  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  /// get the userID from cookies
  const [cookies, setCookies]: any = useCookies(["userId"]);

  /// State to track uploading files with progress
  const [uploadingFiles, setUploadingFiles] = useState<{
    [key: string]: number;
  }>({});
  /// Use ref to track intervals for immediate access
  const intervalsRef = useRef<{ [key: string]: NodeJS.Timeout }>({});

  // Clear any remaining intervals when the component unmounts to avoid leaking timers
  useEffect(() => {
    return () => {
      Object.values(intervalsRef.current).forEach((iv) => clearInterval(iv));
      intervalsRef.current = {};
    };
  }, []);

  /// Function to simulate progress for a file deterministically over 5 minutes
  const simulateProgress = (fileName: string) => {
    const SIMULATION_DURATION_MS = 5 * 60 * 1000; // 5 minutes
  const MAX_SIMULATED_PROGRESS = 95; // cap until actual upload completes (stop just before completion)
    const TICK_MS = 1000; // update every 1s

    const startTime = Date.now();
    let progress = 0;

    const interval = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const fraction = Math.min(1, elapsed / SIMULATION_DURATION_MS);
      progress = fraction * MAX_SIMULATED_PROGRESS;

      setUploadingFiles((prev) => ({
        ...prev,
        [fileName]: Math.min(Math.round(progress), MAX_SIMULATED_PROGRESS),
      }));

      // If we've reached the end of the simulation window, stop the interval to avoid unnecessary work.
      if (elapsed >= SIMULATION_DURATION_MS) {
        clearInterval(interval);
        // remove stored interval since it's no longer active
        if (intervalsRef.current[fileName]) {
          delete intervalsRef.current[fileName];
        }
      }
    }, TICK_MS);

    // Store the interval in ref for immediate access/cleanup by onChange
    intervalsRef.current[fileName] = interval;

    return interval;
  };

  // Truncate filenames in the middle while preserving extension
  function truncateFilenameMiddle(name: string, maxLen = 34) {
    if (!name) return "";
    if (name.length <= maxLen) return name;
    const extIndex = name.lastIndexOf(".");
    const ext = extIndex !== -1 ? name.slice(extIndex) : "";
    const base = ext ? name.slice(0, extIndex) : name;
    // reserve 5 chars for dots
    const keep = Math.max(3, Math.floor((maxLen - ext.length - 5) / 2));
    const start = base.slice(0, keep);
    const end = base.slice(-keep);
    return `${start}.....${end}${ext}`;
  }

  /// get default file to preview if any
  const defaultFileList = botDetails?.defaultFileList;
  /// get new file list
  const newFileList = botDetails?.newFileList;
  /// get delete file list
  const deleteFileList = botDetails?.deleteFileList;

  const props: UploadProps = {
    name: "file",
    multiple: true,
    // action: `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/upload`,
    action:
      "https://torri-extraction-backend-108437277455.us-west3.run.app/process-doc",
    beforeUpload(file) {
      // Check if file already exists in defaultFileList
      const fileExists = defaultFileList?.some(
        (existingFile: any) => existingFile.name === file.name
      );

      // Check if file is currently being uploaded
      const isUploading = uploadingFiles.hasOwnProperty(file.name);

      if (fileExists) {
        message.error(`File "${file.name}" already exists!`);
        return false; // Prevent upload
      }

      if (isUploading) {
        message.error(`File "${file.name}" is currently being uploaded!`);
        return false; // Prevent upload
      }

      return true; // Allow upload
    },
    onChange(info) {
      botContext?.handleChange("isLoading")(true);
      let { status, response } = info.file;

      // Start progress simulation when upload begins (only if not already started)
      if (status === "uploading" && !intervalsRef.current[info.file.name]) {
        simulateProgress(info.file.name);
      }

      if (response?.charLength) {
        /// Clear the interval for this file
        if (intervalsRef.current[info.file.name]) {
          clearInterval(intervalsRef.current[info.file.name]);
          delete intervalsRef.current[info.file.name];
        }

        /// Complete the progress for this file
        setUploadingFiles((prev) => ({
          ...prev,
          [info.file.name]: 100,
        }));

        /// Remove from uploading files after a short delay
        setTimeout(() => {
          setUploadingFiles((prev) => {
            const newState = { ...prev };
            delete newState[info.file.name];
            return newState;
          });
        }, 500);

        /// updating the character count
        botContext?.handleChange("totalCharCount")(
          totalCharCount + response.charLength
        );
        botContext?.handleChange("filesCharCount")(
          filesCharCount + response.charLength
        );
        /// add the file
        // defaultFileList comes from botDetails?.defaultFileList and is
        // undefined for a chatbot with no files yet, so spreading it threw
        // "defaultFileList is not iterable" and the very first upload to a new
        // chatbot always failed. The read above is optional-chained; this use
        // was not.
        botContext?.handleChange("defaultFileList")([
          ...(defaultFileList ?? []),
          { name: info.file.name, ...response },
        ]);
        /// add the file to new file list if the chatbot is getting updated
        if (botDetails?.isUpdateChatbot) {
          botContext?.handleChange("newFileList")([
            ...newFileList,
            { name: info.file.name, ...response },
          ]);
        }

        message.success(`${info.file.name} uploaded successfully!`).then(() => {
          botContext?.handleChange("isLoading")(false);
        });
      } else if (status === "error") {
        /// Clear the interval for this file on error
        if (intervalsRef.current[info.file.name]) {
          clearInterval(intervalsRef.current[info.file.name]);
          delete intervalsRef.current[info.file.name];
        }

        /// Remove from uploading files on error
        setUploadingFiles((prev) => {
          const newState = { ...prev };
          delete newState[info.file.name];
          return newState;
        });

        message.error(`${response}`).then(() => {
          botContext?.handleChange("isLoading")(false);
        });
      }
    },
    data: (file: any) => {
      return { userId: cookies?.userId };
    },
    // Long PDFs time out in process-doc when sent whole, so processDocument
    // sends them as 20-page parts and merges the answers into one.
    customRequest({ file, onSuccess, onError }) {
      processDocument(file as File, { userId: cookies?.userId })
        .then((body) => onSuccess?.(body))
        .catch((err: Error) => {
          const reason = `${(file as File).name} could not be read: ${err?.message || "upload failed"}`;
          onError?.(err, reason);
        });
    },
    onDrop(e) {
      console.log("Dropped files", e.dataTransfer.files);
    },
  };

  /// remove the files
  function removeFile(fileToRemove: any) {
    // same guard as the add path: defaultFileList is undefined until the
    // chatbot has files, and calling .filter on it throws
    const newDefaultFileList = (defaultFileList ?? []).filter((file: any) => {
      return file !== fileToRemove;
    });
    /// add the file to be deleted while retraining
    if (botDetails?.isUpdateChatbot && fileToRemove?.filepath === undefined) {
      botContext?.handleChange("deleteFileList")([
        ...deleteFileList,
        fileToRemove,
      ]);
    } else if (botDetails?.isUpdateChatbot) {
      /// update the newFileList so that we know if we have removed the new file or not
      const updatedNewFileList = newFileList.filter((file: any) => {
        return JSON.stringify(file) !== JSON.stringify(fileToRemove);
      });
      botContext?.handleChange("newFileList")(updatedNewFileList);
    }
    /// updating the character count
    botContext?.handleChange("totalCharCount")(
      totalCharCount - fileToRemove.charLength
    );
    botContext?.handleChange("filesCharCount")(
      filesCharCount - fileToRemove.charLength
    );
    botContext?.handleChange("defaultFileList")(newDefaultFileList);
  }

  /// remove all the documents
  function deleteAll() {
    /// calculate the total characters of the documents
    let totalFileCharCount = 0;
    /// get all the files that need to be deleted from databse first
    const deleteDatabseDoc = defaultFileList?.filter(
      (file: any, index: number) => {
        totalFileCharCount += file?.charLength;
        return file?.id != "" && file?.id != undefined;
      }
    );

    /// the files to the delete list
    botContext?.handleChange("deleteFileList")([
      ...deleteFileList,
      ...deleteDatabseDoc,
    ]);

    /// updating the character count
    botContext?.handleChange("totalCharCount")(
      totalCharCount - totalFileCharCount
    );
    botContext?.handleChange("filesCharCount")(
      filesCharCount - totalFileCharCount
    );

    /// empty the file list
    botContext?.handleChange("defaultFileList")([]);
    botContext?.handleChange("newFileList")([]);
  }

  /// files uploaded more than once (same name): keep the first copy
  const seenNames = new Set<string>();
  const duplicateFiles: any[] = (defaultFileList ?? []).filter((file: any) => {
    if (seenNames.has(file?.name)) return true;
    seenNames.add(file?.name);
    return false;
  });

  function removeDuplicates() {
    const dupSet = new Set(duplicateFiles);
    const removedChars = duplicateFiles.reduce((a: number, f: any) => a + (Number(f?.charLength) || 0), 0);
    if (botDetails?.isUpdateChatbot) {
      const saved = duplicateFiles.filter((f: any) => f?.filepath === undefined);
      const fresh = duplicateFiles.filter((f: any) => f?.filepath !== undefined);
      if (saved.length) botContext?.handleChange("deleteFileList")([...(deleteFileList ?? []), ...saved]);
      if (fresh.length) {
        const freshKeys = new Set(fresh.map((f: any) => JSON.stringify(f)));
        botContext?.handleChange("newFileList")((newFileList ?? []).filter((f: any) => !freshKeys.has(JSON.stringify(f))));
      }
    }
    botContext?.handleChange("totalCharCount")(totalCharCount - removedChars);
    botContext?.handleChange("filesCharCount")(filesCharCount - removedChars);
    botContext?.handleChange("defaultFileList")((defaultFileList ?? []).filter((f: any) => !dupSet.has(f)));
  }

  const fileExt = (name: string) => {
    const ext = String(name || "").split(".").pop()?.toUpperCase() || "FILE";
    return ext.length > 4 ? "FILE" : ext;
  };

  return (
    <div className="source-upload-container">
      <div className="dragger-wrapper">
        <Dragger
          {...props}
          style={{ position: isPlanNotification ? "unset" : "relative" }}
        >
          <div className="su-drop">
            <span className="su-drop__icon" aria-hidden="true">
              <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4" /><path d="m7 9 5-5 5 5" /><path d="M20 16v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3" /></svg>
            </span>
            <span className="su-drop__text">
              <span className="su-drop__title">Drop files to teach your assistant</span>
              <span className="su-drop__sub">PDF, DOC, DOCX, TXT, CSV, XLSX · spreadsheets become searchable tables</span>
            </span>
            <span className="su-drop__btn">Browse files</span>
          </div>
        </Dragger>
      </div>

      {duplicateFiles.length > 0 ? (
        <div className="su-dup">
          <span className="su-dup__icon">!</span>
          <span className="su-dup__text">
            {duplicateFiles.length === 1
              ? `${duplicateFiles[0].name} is uploaded twice.`
              : `${duplicateFiles.length} files are uploaded more than once.`}{" "}
            Remove the extra copies so answers aren&apos;t repeated.
          </span>
          <button className="su-dup__btn" onClick={removeDuplicates}>
            Remove duplicate{duplicateFiles.length === 1 ? "" : "s"}
          </button>
        </div>
      ) : null}

      {(defaultFileList?.length > 0 || Object.keys(uploadingFiles).length > 0) && (
        <section className="su-files">
          <div className="su-files__head">
            <h2>
              Files <span>· {defaultFileList?.length || 0}</span>
            </h2>
            {defaultFileList?.length > 0 && (
              <button className="su-files__clear" onClick={deleteAll}>
                Delete all
              </button>
            )}
          </div>

          {/* uploading files first */}
          {Object.entries(uploadingFiles).map(([fileName, progress]) => (
            <div key={`uploading-${fileName}`} className="su-file">
              <span className="su-file__ext">{fileExt(fileName)}</span>
              <div className="su-file__info">
                <div className="su-file__name">{truncateFilenameMiddle(fileName)}</div>
                <Progress
                  percent={Math.round(progress)}
                  size="small"
                  status={progress === 100 ? "success" : "active"}
                  showInfo={true}
                  strokeColor="#1f3fae"
                />
              </div>
            </div>
          ))}

          {defaultFileList?.map((file: any, index: number) => {
            const isNew = file?.filepath !== undefined && botDetails?.isUpdateChatbot;
            return (
              <div key={`${file.name}-${index}`} className="su-file">
                <span className={`su-file__ext su-file__ext--${fileExt(file.name).toLowerCase()}`}>{fileExt(file.name)}</span>
                <div className="su-file__info">
                  <div className="su-file__name" title={file.name}>{truncateFilenameMiddle(file.name)}</div>
                  <div className="su-file__meta">{Number(file.charLength || 0).toLocaleString()} characters</div>
                </div>
                <span className={isNew ? "su-tag su-tag--new" : "su-tag"}>{isNew ? "New · retrain to use" : "Searchable"}</span>
                {!isNew && botDetails?.kgFiles?.[file.name] ? (
                  <button
                    type="button"
                    className="su-graph"
                    onClick={() => {
                      botContext?.handleChange("kgFile")(file.name);
                      botContext?.handleChange("activeSource")("graph");
                    }}
                  >
                    View graph · {Number(botDetails.kgFiles[file.name]).toLocaleString()} links
                  </button>
                ) : null}
                <button className="su-file__remove" aria-label={`Remove ${file.name}`} onClick={() => removeFile(file)}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                </button>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}

export default SourceUpload;
