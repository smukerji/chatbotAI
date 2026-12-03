import {
  AssistantFlowStep,
  CreateAssistantFlowContext,
  SelectedAssistantType,
} from "@/app/_helpers/client/Context/CreateAssistantFlowContext";
import React, { useContext, useEffect, useState } from "react";
import SelectAssistantType from "../SelectAssistantType/SelectAssistantType";
import PricingWrapperNew from "@/app/(secure)/home/pricing/_components/PricingWrapperNew";
import ChooseAssistant from "../ChooseAssistant/ChooseAssistant";
import ChooseVoiceAssistantType from "../ChooseVoiceAssistantType/ChooseVoiceAssistantType";
import ChooseIndustryExpert from "../ChooseIndustryExpert/ChooseIndustryExpert";
import ChooseVoiceAssistantExpert from "../ChooseVoiceAssistantExpert/ChooseVoiceAssistantExpert";
import Home from "@/app/(secure)/home/page";
import ShopifySecretModal from "../Modals/ShopifySecretModal";
import VoicebotUsage from "@/app/(secure)/home/BillingAndUsage/_components/VoicebotUsage";
import "../../../home/BillingAndUsage/billing.scss"

function CreateAssitstantContainerItems({
  assistantList,
  selectedAssistantIndex,
  selectedAssistantChangeHandler,
  industryExpertList,
  selecteExpertIndex,
  selectedExpertChangeHandler,
  qaData,
  textData,
  fileData,
  crawlData,
  isModalVisible,
  setIsModalVisible,
  plan,
  voicePlan,
}: any) {
  /// get the context data
  const createAssistantFlowContext: any = useContext(
    CreateAssistantFlowContext
  );
  const createAssistantFlowContextDetails =
    createAssistantFlowContext.createAssistantFlowInfo;

  /// one-page mode: stack every section the user has already reached instead
  /// of swapping full screens. "reached" mirrors the exact skip condition
  /// continuesChangeHandler already uses, so a satisfied Plan step stays hidden
  /// exactly as it does today.
  const stepOrder = [
    AssistantFlowStep.CHOOSE_BOT_TYPE,
    AssistantFlowStep.CHOOSE_PLAN,
    AssistantFlowStep.CHOOSE_ASSISTANT_TYPE,
    AssistantFlowStep.CHOOSE_INDUSTRY_EXPERT,
    AssistantFlowStep.ADD_DATA_SOURCES,
  ];
  const currentIndex = stepOrder.indexOf(
    createAssistantFlowContextDetails?.currentAssistantFlowStep
  );
  const reached = (step: any) => currentIndex >= stepOrder.indexOf(step);
  const planSatisfied =
    createAssistantFlowContextDetails?.creationFlow === SelectedAssistantType.CHAT
      ? !!plan?.price
      : voicePlan > 0;

  return (
    <div className="create-assistant-containerp-items">
      {reached(AssistantFlowStep.CHOOSE_BOT_TYPE) && <SelectAssistantType />}
      {reached(AssistantFlowStep.CHOOSE_PLAN) &&
        !planSatisfied &&
        (createAssistantFlowContextDetails?.creationFlow ===
        SelectedAssistantType.CHAT ? (
          <PricingWrapperNew firstPurchase={true} />
        ) : <VoicebotUsage firstPurchase={true}/>)}
      {reached(AssistantFlowStep.CHOOSE_ASSISTANT_TYPE) &&
        (createAssistantFlowContextDetails?.creationFlow ===
        SelectedAssistantType.CHAT ? (
          <ChooseAssistant />
        ) : (
          <div className="assistant-wrapper">
            <ChooseVoiceAssistantType
              assistantList={assistantList}
              selectedAssistantIndex={selectedAssistantIndex}
              selectedAssistantChangeHandler={selectedAssistantChangeHandler}
            />
          </div>
        ))}
      {reached(AssistantFlowStep.CHOOSE_INDUSTRY_EXPERT) &&
        (createAssistantFlowContextDetails?.creationFlow ===
        SelectedAssistantType.CHAT ? (
          <ChooseIndustryExpert />
        ) : (
          <div className="assistant-wrapper">
            <ChooseVoiceAssistantExpert
              industryExpertList={industryExpertList}
              selecteExpertIndex={selecteExpertIndex}
              selectedExpertChangeHandler={selectedExpertChangeHandler}
            />
          </div>
        ))}
      {reached(AssistantFlowStep.ADD_DATA_SOURCES) && (
        <>
          <div className="title">
            <h1>Create your AI Assistant</h1>
            <span>Add your data sources to train your chatbot</span>
          </div>
          <Home
            qaData={qaData}
            textData={textData}
            fileData={fileData}
            crawlingData={crawlData}
            chatbotName={createAssistantFlowContextDetails?.assistantName}
            botType={"bot-v2"}
            assistantType={`${createAssistantFlowContextDetails?.assistantType?.abbreviation}-${createAssistantFlowContextDetails?.industryExpertType?.abbreviation}`}
            integrations={createAssistantFlowContextDetails?.integrations}
          />
        </>
      )}
      {reached(AssistantFlowStep.ADD_DATA_SOURCES) &&
        createAssistantFlowContextDetails?.industryExpertType?.abbreviation ===
          "shopify" && (
          <ShopifySecretModal
            imageUrl={
              createAssistantFlowContextDetails?.industryExpertType.imageUrl
            }
            isOpen={isModalVisible}
            setIsOpen={setIsModalVisible}
          />
        )}
    </div>
  );
}

export default CreateAssitstantContainerItems;
