import React, { useContext, useState } from "react";
import { CreateBotContext } from "../../_helpers/client/Context/CreateBotContext";
import { Progress, message } from "antd";
import "../SourceForms/source-forms.scss";
import { UserDetailsContext } from "../../_helpers/client/Context/UserDetailsContext";

function Website({
  websiteCharCount,
  totalCharCount,
  isUpdateChatbot,
  chatbotId,
  userId,
}: any) {
  const [progress, setProgress] = useState(0);

  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  /// get userDetails context
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  /// get the crawledlist & deleteCrawlList from context
  const crawledList = botDetails?.crawledList;
  const deleteCrawlList = botDetails?.deleteCrawlList;

  const isLoading = botDetails?.isLoading;

  /// deleting the link
  const deleteLink = (index: number) => {
    /// remove the selected item from array
    let updatedList = [...crawledList];
    let deletedItem: any = updatedList.splice(index, 1);

    /// add the link that need to be deleted while updating the chatbot
    if (isUpdateChatbot && deletedItem[0]?.dataID) {
      botContext?.handleChange("deleteCrawlList")([
        ...deleteCrawlList,
        ...deletedItem,
      ]);
    }

    /// update the count
    botContext?.handleChange("totalCharCount")(
      totalCharCount - deletedItem[0].charCount
    );
    botContext?.handleChange("websiteCharCount")(
      websiteCharCount - deletedItem[0].charCount
    );
    /// update the list
    botContext?.handleChange("crawledList")(updatedList);
  };

  /// menthod to handle the fetching
  const onFetch = async () => {
    /// get the link from context to fetch data
    const value: string = botDetails?.crawlLink;
    let intervalId;
    try {
      /// start the progress bar
      let count = 0;
      botContext?.handleChange("isLoading")(true);

      /// the bar is a time estimate, not real progress, so it stops short of
      /// the end - it used to sit at 99% while the request was already dying
      intervalId = setInterval(() => {
        if (count < 90) setProgress(count++);
      }, 2000);
      /// send the request
      // const response = await fetch(
      //   `${process.env.NEXT_PUBLIC_WEBSITE_URL}api?source=website&sourceURL=${value}`,
      //   {
      //     method: "GET",
      //   }
      // );
      /// A crawl cannot always finish inside one serverless invocation. The API
      /// stops before the function times out and hands back what is still
      /// queued; we ask for the rest here instead of losing the whole crawl to
      /// a 504.
      const MAX_BATCHES = 10;
      let fetchedLinks: any[] = [];
      let pendingUrls: string[] = [];
      let visitedUrls: string[] = [];

      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const options = {
          method: "POST",
          headers: {
            accept: "application/json",
            cache: "no-store",
          },
          body: JSON.stringify({
            sourceURL: value,
            chatbotId: chatbotId,
            userId: userId,
            pendingUrls: pendingUrls,
            visitedUrls: visitedUrls,
            crawledCount: fetchedLinks.length,
          }),
          next: { revalidate: 0 },
        };

        let response: Response;
        try {
          response = await fetch(
            `${process.env.NEXT_PUBLIC_WEBSITE_URL}home/fetch-links/api`,
            options
          );
        } catch (networkErr) {
          if (fetchedLinks.length > 0) {
            message.warning(
              `Network error after ${fetchedLinks.length} pages — saved partial results. Click Fetch again to continue.`
            );
            break;
          }
          throw networkErr;
        }

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          if (fetchedLinks.length > 0) {
            message.warning(
              `Crawl interrupted (${response.status}) after ${fetchedLinks.length} pages — partial results saved.`
            );
            break;
          }
          throw new Error(errText || `HTTP ${response.status}`);
        }

        const data = await response.json();
        if (data?.error) {
          /// a limit reached part way through still keeps the earlier batches
          if (fetchedLinks.length === 0) {
            message.warning(data.error);
            return;
          }
          break;
        }

        fetchedLinks = [...fetchedLinks, ...(data?.fetchedLinks ?? [])];

        if (!data?.partial) break;

        pendingUrls = data?.pendingUrls ?? [];
        visitedUrls = data?.visitedUrls ?? [];
        if (pendingUrls.length === 0) break;

        message.info(
          `Crawled ${fetchedLinks.length} pages so far, continuing (${batch + 1}/${MAX_BATCHES})...`
        );
      }

      if (fetchedLinks.length === 0) {
        message.warning("No pages were crawled. Try again or use a smaller site section.");
        return;
      }

      // Calculate total character count
      let retotalCharCount = 0;

      fetchedLinks?.forEach((item: any) => {
        retotalCharCount += parseInt(item.charCount);
      });

      // Update charCount in the parent component
      botContext?.handleChange("totalCharCount")(
        totalCharCount + retotalCharCount
      );
      botContext?.handleChange("websiteCharCount")(
        websiteCharCount + retotalCharCount
      );

      /// set the fecthed links
      botContext?.handleChange("crawledList")([
        ...crawledList,
        ...fetchedLinks,
      ]);
      setProgress(100);
    } catch (error) {
      setProgress(0);
      console.log("Error while fetching ", error);
      message.error(
        `Crawl failed: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      botContext?.handleChange("isLoading")(false);
      clearInterval(intervalId);
    }
  };

  const deleteAllLinks = () => {
    // console.log(botDetails);
    let totalLinksCharToDelete = 0;
    /// filter the links that need to be deleted from database
    const newDeleteCrawlLinks = crawledList?.filter(
      (link: any, index: number) => {
        totalLinksCharToDelete += link?.charCount;

        return link?.dataID != "" && link?.dataID != undefined;
      }
    );

    /// set the delete crawl list
    botContext?.handleChange("deleteCrawlList")([
      ...deleteCrawlList,
      ...newDeleteCrawlLinks,
    ]);

    /// update the char count
    botContext?.handleChange("totalCharCount")(
      totalCharCount - totalLinksCharToDelete
    );
    botContext?.handleChange("websiteCharCount")(
      websiteCharCount - totalLinksCharToDelete
    );

    /// update the list
    botContext?.handleChange("crawledList")([]);
  };

  const linkLimit = userDetails?.plan?.websiteCrawlingLimit;
  return (
    <div className="website-source-container sx-stack">
      <div className="sx-card sx-web">
        <div className="sx-head">
          <span className="sx-head__icon sx-head__icon--mint">WWW</span>
          <div>
            <h2 className="sx-title">Read your website</h2>
            <p className="sx-sub">Paste your homepage. It follows the links and learns every page (not files).</p>
          </div>
        </div>
        <form
          className="input-container sx-url"
          onSubmit={(e) => {
            e.preventDefault();
            if (!isLoading) onFetch();
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#7a7168" strokeWidth="2" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>
          <input
            type="text"
            aria-label="Website address"
            className={`${isLoading ? "disabled" : ""}`}
            placeholder="https://yourbusiness.com"
            onChange={(event) => botContext?.handleChange("crawlLink")(event?.target.value)}
            disabled={isLoading}
            value={botDetails?.crawlLink}
          />
          <button type="submit" className={`sx-btn ${isLoading ? "disabled" : ""}`} disabled={isLoading}>
            {isLoading ? "Reading…" : "Fetch links"}
          </button>
        </form>
        {isLoading || (progress > 0 && progress < 100) ? (
          <Progress status="active" percent={progress} strokeColor="#1f3fae" trailColor="#e8edfb" />
        ) : null}
        <div className="sx-foot sx-foot--bare">
          <span className="sx-muted">Tip: start with the page that links to everything, usually the homepage.</span>
          <span className="sx-count">
            {crawledList?.length || 0}
            {linkLimit ? ` / ${linkLimit}` : ""} pages
          </span>
        </div>
      </div>

      {crawledList?.length > 0 ? (
        <section className="sx-card sx-list">
          <div className="sx-list__head">
            <h2 className="sx-title sx-title--sm">
              Included pages <span>· {crawledList.length}</span>
            </h2>
            <button className="sx-link-danger" onClick={deleteAllLinks}>
              Delete all
            </button>
          </div>
          <div className="fetched-links-container">
            {crawledList.map((item: any, index: number) => (
              <div className="sx-row" key={index}>
                <span className="sx-row__dot" aria-hidden="true" />
                <span className="sx-row__url" title={item.crawlLink}>
                  {String(item.crawlLink || "").replace(/^https?:\/\//, "")}
                </span>
                <span className="sx-row__meta">{Number(item.charCount || 0).toLocaleString()} chars</span>
                <button className="sx-icon-btn" aria-label={`Remove ${item.crawlLink}`} onClick={() => deleteLink(index)}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

export default Website;
export const revalidate = 10;
