import React, { useContext } from "react";
import "../SourceForms/source-forms.scss";
import { CreateBotContext } from "../../_helpers/client/Context/CreateBotContext";

export default function Text({ totalCharCount, textCharCount }: any) {
  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  /// get the state from context
  const text = botDetails?.text;
  // function handleTextChange(e: any) {
  //   /// update the text count
  //   let prev = text.length;
  //   setText(e.target.value);
  //   const count = e.target.value.length;
  //   setTextLength(count);
  //   updateCharCount(getCharCount - prev + count);
  //   prev = count;
  // }

  // return (
  //   <div className="text-source-container">
  //     <textarea
  //       className="text-area"
  //       name="text"
  //       cols={90}
  //       rows={25}
  //       placeholder="data"
  //       onChange={handleTextChange}
  //       value={text}
  //     ></textarea>
  //     {textLength > 0 && <p>{textLength} characters</p>}
  //   </div>
  // );

  function handleTextChange(e: any) {
    /// update the text count
    let prev = text.length;
    botContext.handleChange("text")(e.target.value);
    const count = e.target.value.length;
    botContext.handleChange("textCharCount")(count);
    botContext?.handleChange("totalCharCount")(totalCharCount - prev + count);

    prev = count;
  }

  return (
    <div className="text-source-container sx-card">
      <div className="sx-head">
        <span className="sx-head__icon sx-head__icon--violet">TXT</span>
        <div>
          <h2 className="sx-title">Teach it with text</h2>
          <p className="sx-sub">Paste opening hours, prices, policies or anything customers ask about.</p>
        </div>
      </div>
      <textarea
        className="text-area sx-textarea"
        name="text"
        aria-label="Text for your assistant"
        placeholder={"For example:\nWe are open Monday to Saturday, 9am to 7pm.\nA standard check-up costs $40 and takes 30 minutes."}
        onChange={handleTextChange}
        value={text}
      ></textarea>
      <div className="sx-foot">
        <span className="sx-muted">Plain sentences work best. One topic per line.</span>
        <span className="sx-count">{Number(textCharCount || 0).toLocaleString()} characters</span>
      </div>
    </div>
  );
}
