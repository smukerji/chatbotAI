import { shopifyCredentials } from "@/app/_helpers/server/shopify";
// function to book get the customer orders
export async function POST(_request: any) {
  const data = await _request.json();
  const { email, chatbotId } = data;
  /// check the availability from the third part api
  try {
    /// get the integrations access keys for the chatbot
    const creds = await shopifyCredentials(chatbotId);
    if (!creds) {
      return new Response(JSON.stringify({ error: "no shopify store connected" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    const shop = creds.store;
    const accessToken = creds.token;

    const query = `{
                        customers(first: 1, query: "${email}") {
                            edges {
                            node {
                                id
                                firstName
                                lastName
                                email
                                orders(first: 50) {
                                edges {
                                    node {
                                    id
                                    name
                                    processedAt
                                    totalPriceSet {
                                                        shopMoney{
                                        amount
                                        currencyCode
                                        }
                                    }
                                    lineItems(first: 5) {
                                        edges {
                                        node {
                                            title
                                            quantity
                                        }
                                        }
                                    }
                                    }
                                }
                                }
                            }
                            }
                        }
                        }

                `;

    const response = await fetch(
      `https://${shop}/admin/api/2024-10/graphql.json`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Access-Token": accessToken, // Include access token
        },
        body: JSON.stringify({ query }),
      }
    );

    const responseData = await response.json();

    /// shopify answers HTTP 200 with an `errors` array for auth failures,
    /// revoked tokens and missing scopes (read_customers / read_orders are
    /// separate grants). `data` is null, the chaining below short-circuits, and
    /// this used to look identical to "that customer has no orders".
    if (responseData?.errors) {
      console.error(
        "[shopify/get_customer_orders] GraphQL errors:",
        JSON.stringify(responseData.errors).slice(0, 500)
      );
      return new Response(
        JSON.stringify({
          error: "shopify query failed",
          detail: responseData.errors,
        }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      );
    }

    /// prepare the data

    const orders = responseData?.data?.customers?.edges?.map(
      (customer: any) => {
        return {
          id: customer.node.id,
          firstName: customer.node.firstName,
          lastName: customer.node.lastName,
          email: customer.node.email,
          orders: customer.node.orders.edges.map((order: any) => {
            return {
              id: order.node.id,
              name: order.node.name,
              processedAt: order.node.processedAt,
              totalPrice: order.node.totalPriceSet.shopMoney.amount,
              currency: order.node.totalPriceSet.shopMoney.currencyCode,
              lineItems: order.node.lineItems.edges.map((lineItem: any) => {
                return {
                  title: lineItem.node.title,
                  quantity: lineItem.node.quantity,
                };
              }),
            };
          }),
        };
      }
    );

    return new Response(JSON.stringify(orders ?? []), {
      headers: {
        "Content-Type": "application/json",
      },
    });
  } catch (error) {
    console.error("[shopify/get_customer_orders] request failed:", error);
    return new Response(
      JSON.stringify({
        error: "shopify request failed",
        detail: (error as Error)?.message ?? String(error),
      }),
      { status: 502, headers: { "Content-Type": "application/json" } }
    );
  }
}
