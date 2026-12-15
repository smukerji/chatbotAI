import { message } from "antd";
import React from "react";

function QAAdd({
  onQuestionChange,
  onAnswerChange,
  onDelete,
  question,
  answer,
  fileName,
  onImageChange,
  index,
}: any) {
  const handleFileChange = (e: any) => {
    const selectedFile = e.target.files[0];
    // Check if a file is selected and it's an image
    if (selectedFile && isImageFile(selectedFile)) {
      onImageChange(selectedFile);
    } else {
      // Display an error message or handle the invalid file selection as needed
      message.error("Invalid file format.");
      return;
    }
  };

  const removeImage = () => {
    onImageChange("");
  };

  // Function to check if a file is an image
  const isImageFile = (file: any) => {
    const acceptedImageTypes = ["image/jpeg", "image/png", "image/gif"];
    return acceptedImageTypes.includes(file.type);
  };

  const hasImage =
    typeof fileName == "string" ? fileName.toLowerCase() != "no file uploaded" && fileName !== "" : !!fileName;
  const imageName = typeof fileName == "string" ? fileName : fileName?.name;

  return (
    <>
      <div className="sx-qa__top">
        <span className="sx-qa__num">Q{index + 1}</span>
        <button className="sx-icon-btn" aria-label={`Delete question ${index + 1}`} onClick={onDelete}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
        </button>
      </div>
      <label className="question sx-field">
        <span className="sx-label">Question</span>
        <textarea
          rows={2}
          placeholder="How much is a check-up?"
          value={question}
          onChange={(e) => {
            onQuestionChange(e.target.value);
          }}
        ></textarea>
      </label>
      <label className="answer sx-field">
        <span className="sx-label">Answer</span>
        <textarea
          rows={3}
          placeholder="A standard check-up is $40 and takes about 30 minutes."
          value={answer}
          onChange={(e) => {
            onAnswerChange(e.target.value);
          }}
        ></textarea>
      </label>

      <div className="sx-qa__image">
        <input id={`fileInput${index}`} type="file" accept="image/*" onChange={handleFileChange} style={{ display: "none" }} />
        <label htmlFor={`fileInput${index}`} className="sx-chip-btn">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="3" y="3" width="18" height="18" rx="3" /><circle cx="9" cy="9" r="2" /><path d="m21 15-5-5L5 21" /></svg>
          {hasImage ? "Change image" : "Add image"}
        </label>
        {hasImage ? (
          <span className="sx-file-chip">
            <span className="sx-file-chip__name">{imageName}</span>
            <button aria-label="Remove image" onClick={removeImage}>×</button>
          </span>
        ) : (
          <span className="sx-muted">Optional: shown with the answer</span>
        )}
      </div>
    </>
  );
}

export default QAAdd;
