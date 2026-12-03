import React from "react";
import TrLoader from "@/app/_components/TrLoader";
import "../../pricing/stripe.scss";

function Loader({ label }: { label?: string }) {
  return (
    <div className="example">
      <TrLoader label={label} size="large" />
    </div>
  );
}

export default Loader;
