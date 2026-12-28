type TextInputLike = {
  readonly text: string;
  setText(text: string): void;
};

export function syncPendingUserInputCustomAnswer(
  input: TextInputLike | null,
  customAnswer: string,
) {
  if (input !== null && input.text !== customAnswer) {
    input.setText(customAnswer);
  }
}
