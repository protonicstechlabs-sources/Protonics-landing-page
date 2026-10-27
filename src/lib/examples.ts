// Example customer messages for the homepage's before/after counter. Examples only (labelled as such on the page);
// the same kinds of message the old message board used. forYou = the agent passes it to the owner.
export type ExampleNote = { text: string; forYou: boolean };

export const EXAMPLE_NOTES: ExampleNote[] = [
  { text: 'Table for 4 this Saturday at 8?', forYou: false },
  { text: 'Is the kitchen open now?', forYou: false },
  { text: 'Do you have this in size M?', forYou: false },
  { text: 'Can you cater for 60 people next month?', forYou: true },
  { text: 'What time do you close today?', forYou: false },
  { text: 'Can you deliver to Adyar?', forYou: false },
  { text: 'I was charged twice', forYou: true },
  { text: 'Do you have a vegan menu?', forYou: false },
  { text: 'Where is my order?', forYou: false },
  { text: 'Can I book a demo?', forYou: false },
];
