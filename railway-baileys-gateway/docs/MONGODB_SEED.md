# MongoDB Atlas seed data for the n8n workflow

The Railway Gateway intentionally does **not** connect to Atlas. n8n reads and writes MongoDB directly using the credential you connected in n8n. The single n8n workflow uses these collections:

- `businesses`
- `ai_settings`
- `customers`
- `conversations`
- `messages`
- `leads`
- `handoff_requests`

The `Load Business Rules` node queries `businesses` by `_id`, where `_id` must equal the `business_id` assigned when you create the Railway WhatsApp session. `Load AI Settings` queries `ai_settings` by `business_id`.

Create one business document (use your real business information):

```json
{
  "_id": "baloch_web",
  "name": "Baloch Web Services",
  "description": "Describe your business here.",
  "services": [
    { "name": "Website Development", "description": "Business and portfolio websites", "active": true },
    { "name": "Shopify Store Development", "description": "Shopify store setup and customization", "active": true },
    { "name": "E-commerce Development", "description": "Online store development", "active": true }
  ],
  "handoff_rules": {
    "keywords": [],
    "urgent_requires_human": false,
    "high_value_requires_human": true
  }
}
```

Create one AI settings document:

```json
{
  "business_id": "baloch_web",
  "persona": "Friendly and professional customer support representative",
  "instructions": "Reply in the customer's language. Ask one useful question at a time. Do not invent prices or delivery times.",
  "business_info": "Add your real business contact details and service information.",
  "services": [],
  "faq": [],
  "temperature": 0.4,
  "min_confidence": 0.55,
  "handoff_message": "I will connect you with a team member shortly.",
  "fallback_message": "Thanks for your message. A team member will get back to you shortly."
}
```

Do not copy fictional prices or policies into production. Add only verified business details.

## Recommended indexes

Use MongoDB Atlas Data Explorer or the Atlas UI to create indexes:

- `customers`: unique compound index `{ customer_key: 1 }`
- `conversations`: unique index `{ conversation_id: 1 }`
- `messages`: unique index `{ message_key: 1 }`; query index `{ business_id: 1, conversation_id: 1, created_at: -1 }`
- `leads`: unique index `{ lead_key: 1 }`
- `handoff_requests`: unique index `{ handoff_key: 1 }`

The workflow uses upserts by these keys, which protects against duplicate inserts when an event is retried.
